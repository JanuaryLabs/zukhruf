import { randomBytes } from 'node:crypto';

import { quote } from '@zukhruf/errors';
import {
  SqlServerColumnNotFoundError,
  type SqlServerParameters,
  type SqlServerQueryable,
  type SqlServerRow,
  SqlServerTableDoesNotExistError,
  quoteIdentifier,
} from '@zukhruf/sql/sqlserver';

import type {
  DriftReport,
  DriftedObject,
  Leftover,
  RemovedTable,
  Rows,
} from '../drift.ts';
import { declarationName, leftoversOf, refuseOthers } from '../ownership.ts';
import { SchemaDriftError } from '../schema-drift-error.ts';
import {
  type CatalogName,
  type DeclaredStatement,
  type FullTextStatement,
  type TransactionalStatement,
  declared,
} from './sqlserver-statement.ts';

type ObjectDrift = 'missing' | 'stale';

const LEDGER = 'zukhruf_schema_drift';

// The characters that the owner column of the ledger holds.
const OWNER_CHARACTERS = 400;

// The types of sys.objects that each kind of object has, between spaces.
const TYPES: Readonly<Record<DeclaredStatement['kind'], string>> = {
  table: ' U ',
  view: ' V ',
  sequence: ' SO ',
  function: ' FN IF TF FS FT ',
  procedure: ' P PC ',
  trigger: ' TR TA ',
  index: '',
  schema: '',
  'fulltext catalog': '',
  'fulltext index': '',
};

// The DML trigger of the catalog that a row of d declares: its name in its
// schema, on its table or view.
const TRIGGER = `SELECT 1 FROM sys.triggers AS t JOIN sys.objects AS o ON o.object_id = t.object_id JOIN sys.schemas AS s ON s.schema_id = o.schema_id
  WHERE s.name = d.[schema] AND t.name = d.name AND t.parent_id = OBJECT_ID(QUOTENAME(d.[schema]) + N'.' + QUOTENAME(d.[table]))`;

// Whether the catalog lists the object of each row of d.
const PRESENT = `CASE
  WHEN d.kind = N'schema' THEN CASE WHEN EXISTS (SELECT 1 FROM sys.schemas AS s WHERE s.name = d.name) THEN 1 ELSE 0 END
  WHEN d.kind = N'trigger' THEN CASE WHEN EXISTS (${TRIGGER}) THEN 1 ELSE 0 END
  WHEN d.kind = N'fulltext catalog' THEN CASE WHEN EXISTS (SELECT 1 FROM sys.fulltext_catalogs AS c WHERE c.name = d.name) THEN 1 ELSE 0 END
  WHEN d.kind = N'fulltext index' THEN CASE WHEN EXISTS (SELECT 1 FROM sys.fulltext_indexes AS f WHERE f.object_id = OBJECT_ID(QUOTENAME(d.[schema]) + N'.' + QUOTENAME(d.name), N'U')) THEN 1 ELSE 0 END
  WHEN d.kind = N'index' THEN CASE WHEN EXISTS (SELECT 1 FROM sys.indexes AS i JOIN sys.objects AS o ON o.object_id = i.object_id JOIN sys.schemas AS s ON s.schema_id = o.schema_id WHERE s.name = d.[schema] AND o.name = d.[table] AND i.name = d.name) THEN 1 ELSE 0 END
  ELSE CASE WHEN EXISTS (SELECT 1 FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id WHERE s.name = d.[schema] AND o.name = d.name AND CHARINDEX(N' ' + RTRIM(o.type) + N' ', d.types) > 0) THEN 1 ELSE 0 END
END`;

// Whether a declared trigger is disabled: its statement makes it enabled, so
// a disabled one is stale, as sqlpackage's IgnoreDmlTriggerState=False has it.
const DISABLED = `CASE WHEN d.kind = N'trigger' AND EXISTS (${TRIGGER} AND t.is_disabled = 1) THEN 1 ELSE 0 END`;

// The lock of the package, which the transaction owns (ADR 0014).
const LOCK = `DECLARE @locked int;
EXEC @locked = sys.sp_getapplock @Resource = N'@zukhruf/schema-drift', @LockMode = 'Exclusive', @LockOwner = 'Transaction';
IF @locked < 0 THROW 51000, N'apply could not take the lock of @zukhruf/schema-drift.', 1;`;

// One statement of full-text DDL under the lock of the package, which the
// session owns: the DDL cannot run in a user transaction (error 574). The
// statement releases the lock itself, also when the work fails, so a pooled
// session that the host's driver does not reset keeps no lock (ADR 0019).
function underSessionLock(work: string): string {
  const release = `EXEC sys.sp_releaseapplock @Resource = N'@zukhruf/schema-drift', @LockOwner = 'Session';`;
  return `DECLARE @locked int;
EXEC @locked = sys.sp_getapplock @Resource = N'@zukhruf/schema-drift', @LockMode = 'Exclusive', @LockOwner = 'Session';
IF @locked < 0 THROW 51000, N'apply could not take the lock of @zukhruf/schema-drift.', 1;
BEGIN TRY
${work}
${release}
END TRY
BEGIN CATCH
${release}
THROW;
END CATCH`;
}

// The ledger rows of the objects that apply made: their checksum and their
// owner, whether a row was there or not.
function ledgerMerge(
  ledger: string,
  owner: string,
  written: readonly DeclaredStatement[],
): { readonly sql: string; readonly parameters: SqlServerParameters } {
  return {
    sql: `MERGE ${ledger} WITH (HOLDLOCK) AS l
USING (VALUES ${written.map((_, index) => `(@n${index}, @k${index}, @c${index})`).join(', ')}) AS d (name, kind, checksum)
ON l.kind = d.kind AND l.name = d.name
WHEN MATCHED THEN UPDATE SET checksum = d.checksum, applied_at = SYSUTCDATETIME(), owner = @owner
WHEN NOT MATCHED THEN INSERT (name, kind, checksum, owner) VALUES (d.name, d.kind, d.checksum, @owner);`,
    parameters: {
      owner,
      ...Object.fromEntries(
        written.flatMap(({ qualified, kind, checksum }, index) => [
          [`n${index}`, qualified],
          [`k${index}`, kind],
          [`c${index}`, checksum],
        ]),
      ),
    },
  };
}

function inTransaction(
  statement: DeclaredStatement,
): statement is TransactionalStatement {
  return (
    statement.kind !== 'fulltext catalog' && statement.kind !== 'fulltext index'
  );
}

// The schema, the name and the table that PRESENT reads from a row of d.
function catalogColumns(
  statement: DeclaredStatement,
): readonly [schema: string, name: string, table: string] {
  switch (statement.kind) {
    case 'fulltext catalog':
      return ['', statement.name, ''];
    case 'fulltext index':
      return [statement.table.schema, statement.table.name, ''];
    case 'index':
    case 'trigger':
      return [
        statement.object.schema,
        statement.object.name,
        statement.table.name,
      ];
    default:
      return [statement.object.schema, statement.object.name, ''];
  }
}

// A ledger row that the declaration owns and no longer names, with the
// names of its object as the catalog has them, or null when the catalog does
// not list it.
type Removed = {
  readonly kind: string;
  readonly name: string;
  readonly object: CatalogName | null;
  /** The table of an index. */
  readonly table: string | null;
};

// The types of sys.objects of each kind that a ledger row names.
const LEDGER_TYPES = `CASE l.kind ${Object.entries(TYPES)
  .filter(([, types]) => types !== '')
  .map(([kind, types]) => `WHEN N'${kind}' THEN N'${types}'`)
  .join(' ')} ELSE N'' END`;

// The declared objects as rows of (kind, name), from @named.
const NAMED = `SELECT 1 FROM OPENJSON(@named) WITH (kind nvarchar(20) '$[0]', name nvarchar(400) '$[1]') AS d WHERE d.kind = l.kind AND d.name = l.name`;

// One batch for the ledger rows of the declaration (@owner): it deletes the
// rows that the declaration owns and does not name, but for the full-text
// rows, which apply removes outside its transaction, and gives each with its
// object in the catalog; and it claims the rows of its objects that an older
// version wrote, with no owner, though nothing drifted.
// The object in the catalog of the ledger row l: its schema, its name and,
// for an index, its table; no row when the catalog does not store it.
const CATALOG_OBJECT = `SELECT TOP (1) c.[schema], c.object, c.[table] FROM (
  SELECT s.name AS [schema], o.name AS object, CAST(NULL AS sysname) AS [table]
  FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id
  WHERE s.name + N'.' + o.name = l.name AND CHARINDEX(N' ' + RTRIM(o.type) + N' ', ${LEDGER_TYPES}) > 0
  UNION ALL
  SELECT s.name, i.name, o.name
  FROM sys.indexes AS i JOIN sys.objects AS o ON o.object_id = i.object_id JOIN sys.schemas AS s ON s.schema_id = o.schema_id
  WHERE l.kind = N'index' AND s.name + N'.' + o.name + N'.' + i.name = l.name
  UNION ALL
  SELECT CAST(NULL AS sysname), c.name, CAST(NULL AS sysname)
  FROM sys.fulltext_catalogs AS c
  WHERE l.kind = N'fulltext catalog' AND c.name = l.name
  UNION ALL
  SELECT s.name, o.name, o.name
  FROM sys.fulltext_indexes AS f JOIN sys.objects AS o ON o.object_id = f.object_id JOIN sys.schemas AS s ON s.schema_id = o.schema_id
  WHERE l.kind = N'fulltext index' AND s.name + N'.' + o.name = l.name
) AS c`;

const REMOVED = (
  ledger: string,
) => `DECLARE @deleted TABLE (kind nvarchar(20) NOT NULL, name nvarchar(400) NOT NULL);
DELETE l OUTPUT deleted.kind, deleted.name INTO @deleted FROM ${ledger} AS l WHERE l.owner = @owner AND l.kind NOT IN (N'fulltext catalog', N'fulltext index') AND NOT EXISTS (${NAMED});
UPDATE l SET owner = @owner FROM ${ledger} AS l WHERE l.owner IS NULL AND EXISTS (${NAMED});
SELECT l.kind, l.name, x.[schema], x.object, x.[table]
FROM @deleted AS l
OUTER APPLY (${CATALOG_OBJECT}) AS x
ORDER BY l.kind, l.name`;

function qualify({ schema, name }: CatalogName): string {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`;
}

function sameName(a: CatalogName, b: CatalogName): boolean {
  return a.schema === b.schema && a.name === b.name;
}

/**
 * The tables, indexes, views, sequences, functions, procedures, triggers and
 * schemas that a package owns in a SQL Server database, by the CREATE
 * statements that make them, one statement for each object. The constructor
 * reads the kind and the qualified name of each statement from its head (ADR
 * 0011), and the checksum of its tokens (ADR 0010). `drift` compares each
 * checksum with the ledger row of its object (ADR 0009); `apply` makes each
 * missing object and replaces or rebuilds each stale one (ADR 0012), in one
 * transaction with XACT_ABORT on, under the lock of the package (ADR 0014).
 */
export class SqlServerDeclaration {
  /** The statements as the caller gave them, in order, frozen, so a package can compose another package's declaration into its own. */
  readonly statements: readonly string[];
  readonly #statements: readonly DeclaredStatement[];
  readonly #ledger: string;
  readonly #name: string;

  /**
   * name owns each object of the declaration in the ledger: the package
   * gives it, '<npm package>/<declaration>', the same on every host. apply
   * refuses an object other than a schema that another name owns, and drops
   * each object that its name owns and no longer names; a schema only loses
   * its ledger row (ADR 0002). A name of more than 400 characters, the size
   * of the owner column of the ledger, throws RangeError.
   * ledgerSchema is the schema of the ledger table. Default: 'dbo'.
   */
  constructor(
    statements: readonly string[],
    options: { readonly name: string; readonly ledgerSchema?: string },
  ) {
    this.#name = declarationName(options);
    // A check, not a trial: the ledger takes the name late in apply, on the
    // server.
    if (this.#name.length > OWNER_CHARACTERS)
      throw new RangeError(
        `The ledger of a SQL Server declaration keeps a name of at most ${OWNER_CHARACTERS} characters; ${quote(this.#name)} has ${this.#name.length}.`,
      );
    this.statements = Object.freeze([...statements]);
    const read = this.statements.map(declared);
    const keys = new Set<string>();
    for (const [index, statement] of read.entries()) {
      const key = `${statement.kind} ${statement.qualified}`;
      if (keys.has(key))
        throw new Error(`A declaration names each object once: ${key}`);
      keys.add(key);
      // A trigger comes after the table or the view that it is on, so apply
      // makes them first.
      if (
        statement.kind === 'trigger' &&
        !read
          .slice(0, index)
          .some(
            (earlier) =>
              (earlier.kind === 'table' || earlier.kind === 'view') &&
              sameName(earlier.object, statement.table),
          )
      )
        throw new Error(
          `A trigger of a declaration is on a table or a view that an earlier statement makes: ${statement.statement}`,
        );
    }
    this.#statements = read;
    this.#ledger = qualify({
      schema: options.ledgerSchema ?? 'dbo',
      name: LEDGER,
    });
  }

  /** The drift of the declaration, and each declared object that is missing or stale, in the order of the declaration. */
  async drift(
    queryable: Pick<SqlServerQueryable, 'query'>,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<DriftReport> {
    const rows = await this.#readAll(queryable, options);
    return this.#report(
      this.#drifts(rows.filter(({ position }) => position !== null)),
      leftoversOf(rows),
    );
  }

  /** Throws SchemaDriftError when the drift is not 'fits'. A package calls it when it opens (ADR 0007). */
  async check(
    queryable: Pick<SqlServerQueryable, 'query'>,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<void> {
    const { drift, objects } = await this.drift(queryable, options);
    if (drift !== 'fits') throw new SchemaDriftError(objects);
  }

  /** The host chooses rows when it applies. It has no default. */
  async apply(
    queryable: SqlServerQueryable,
    options: { readonly rows: Rows; readonly signal?: AbortSignal },
  ): Promise<void> {
    const { rows, ...queryOptions } = options;
    // A JavaScript caller can give any value.
    const given: unknown = rows;
    if (given !== 'replace' && given !== 'keep')
      throw new TypeError(
        `apply needs rows: 'replace' or 'keep'. It has no default. It got ${String(given)}.`,
      );
    // apply gives the transaction no signal: an aborted signal stops apply
    // before it begins one.
    options.signal?.throwIfAborted();
    // Full-text DDL cannot run inside a user transaction (error 574), so it
    // runs before the transaction and after it (ADR 0019).
    await this.#dropFullText(queryable, queryOptions);
    await queryable.transaction(async (transaction) => {
      // The lock's batch asks the catalog whether the ledger exists, and
      // whether it has the owner of each row, where drift tries the ledger
      // and catches 208.
      const [found] = await transaction.query(
        `SET XACT_ABORT ON;
${LOCK}
SELECT CASE WHEN OBJECT_ID(@ledger, N'U') IS NULL THEN 0 ELSE 1 END AS ledger, CASE WHEN COL_LENGTH(@ledger, N'owner') IS NULL THEN 0 ELSE 1 END AS owner;`,
        { ledger: this.#ledger },
        queryOptions,
      );
      const ledger = found?.ledger === 1;
      // A ledger that a version before the owner wrote gets the column; its
      // rows have none until a declaration that names them claims them. The
      // read that names the column compiles after it, in its own batch.
      if (ledger && found.owner !== 1)
        await transaction.query(
          `SET XACT_ABORT ON;\nALTER TABLE ${this.#ledger} ADD owner nvarchar(${OWNER_CHARACTERS}) NULL;`,
          {},
          queryOptions,
        );
      const read = await this.#read(
        transaction,
        ledger ? 'owner' : 'none',
        queryOptions,
      );
      this.#refuseOthers(read);
      const drifts = this.#drifts(read);
      const transactional = this.#statements.filter(inTransaction);
      const work = new Map(
        [...drifts].filter(
          (entry): entry is [TransactionalStatement, ObjectDrift] =>
            inTransaction(entry[0]),
        ),
      );
      const application = new Application(
        transaction,
        transactional,
        work,
        rows,
        queryOptions,
      );
      const named = JSON.stringify(
        this.#statements.map(({ kind, qualified }) => [kind, qualified]),
      );
      if (ledger)
        // Each object that the name owns and the declaration no longer names
        // goes, with its ledger row (ADR 0002).
        await application.remove(
          (
            await application.query(REMOVED(this.#ledger), {
              owner: this.#name,
              named,
            })
          ).map((row): Removed => ({
            kind: String(row.kind),
            name: String(row.name),
            object:
              row.schema === null
                ? null
                : catalogName({ ...row, name: row.object }),
            table: typeof row.table === 'string' ? row.table : null,
          })),
        );
      // The indexes on the declared tables and the triggers on the declared
      // tables and views that the declaration does not name go next, with
      // each rows option, as sqlpackage drops them (DropIndexesNotInSource,
      // DropDmlTriggersNotInSource; ADR 0002), but not one that another
      // declaration owns. A rebuild then has none to carry.
      const undeclared = await application.dropUndeclared(
        ledger ? { ledger: this.#ledger, owner: this.#name } : undefined,
      );
      // The ledger row of a dropped one, which an older version wrote.
      if (ledger && undeclared.length > 0)
        await application.query(
          `DELETE l FROM ${this.#ledger} AS l WHERE l.owner IS NULL AND EXISTS (SELECT 1 FROM OPENJSON(@dropped) WITH (kind nvarchar(20) '$[0]', name nvarchar(400) '$[1]') AS d WHERE d.kind = l.kind AND d.name = l.name)`,
          { dropped: JSON.stringify(undeclared) },
        );
      const made =
        work.size > 0
          ? await application.run()
          : new Set<TransactionalStatement>();
      // The full-text step after the transaction writes its rows into the
      // ledger that the transaction makes.
      if (!ledger && drifts.size > 0)
        await application.query(
          `CREATE TABLE ${this.#ledger} (name nvarchar(400) NOT NULL, kind nvarchar(20) NOT NULL, checksum char(64) NOT NULL, applied_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(), owner nvarchar(${OWNER_CHARACTERS}) NULL, PRIMARY KEY (kind, name))`,
        );
      const written = transactional.filter((statement) => made.has(statement));
      if (written.length > 0) {
        const merge = ledgerMerge(this.#ledger, this.#name, written);
        await application.query(merge.sql, merge.parameters);
      }
      await application.removeLate();
      // A view that is not schema-bound and read a dropped object is
      // refreshed last, after run made what it reads; one that still reads a
      // dropped object fails with the error of the database.
      await application.refresh();
    });
    await this.#makeFullText(queryable, queryOptions);
  }

  // Before the transaction: drops each full-text index that the name owns
  // and the declaration no longer names, each declared one that is stale or
  // whose catalog or key index is stale, and then each catalog that the name
  // owns and no longer names. A key index cannot drop while a full-text index
  // uses it (error 7613), nor a catalog while an index is in it (7668).
  async #dropFullText(
    queryable: Pick<SqlServerQueryable, 'query'>,
    options: { readonly signal?: AbortSignal },
  ): Promise<void> {
    const rows = await this.#readAll(queryable, options);
    this.#refuseOthers(rows);
    const drifts = this.#drifts(rows);
    const stale = (statement: DeclaredStatement | undefined) =>
      statement !== undefined && drifts.get(statement) === 'stale';
    for (const statement of this.#statements) {
      if (statement.kind !== 'fulltext index') continue;
      const drift = drifts.get(statement);
      if (drift === 'missing') continue;
      if (
        drift === 'stale' ||
        stale(
          this.#statements.find(
            (catalog) =>
              catalog.kind === 'fulltext catalog' &&
              catalog.name === statement.catalog,
          ),
        ) ||
        stale(
          this.#statements.find(
            (index) =>
              index.kind === 'index' &&
              sameName(index.table, statement.table) &&
              index.object.name === statement.keyIndex,
          ),
        )
      )
        await queryable.query(
          underSessionLock(
            `IF EXISTS (SELECT 1 FROM sys.fulltext_indexes WHERE object_id = OBJECT_ID(@table, N'U')) EXEC sys.sp_executesql @drop;`,
          ),
          {
            table: qualify(statement.table),
            drop: `DROP FULLTEXT INDEX ON ${qualify(statement.table)}`,
          },
          options,
        );
    }
    const leftovers = leftoversOf(rows);
    for (const kind of ['fulltext index', 'fulltext catalog'] as const)
      for (const leftover of leftovers.filter((row) => row.kind === kind))
        await queryable.query(
          underSessionLock(
            `DECLARE @drop nvarchar(max) = ${
              kind === 'fulltext index'
                ? `(SELECT TOP (1) N'DROP FULLTEXT INDEX ON ' + QUOTENAME(s.name) + N'.' + QUOTENAME(o.name) FROM sys.fulltext_indexes AS f JOIN sys.objects AS o ON o.object_id = f.object_id JOIN sys.schemas AS s ON s.schema_id = o.schema_id WHERE s.name + N'.' + o.name = @name)`
                : `(SELECT N'DROP FULLTEXT CATALOG ' + QUOTENAME(c.name) FROM sys.fulltext_catalogs AS c WHERE c.name = @name)`
            };
IF @drop IS NOT NULL EXEC sys.sp_executesql @drop;
DELETE FROM ${this.#ledger} WHERE kind = @kind AND name = @name AND owner = @owner;`,
          ),
          { name: leftover.name, kind, owner: this.#name },
          options,
        );
  }

  // After the transaction: makes each missing or stale catalog, then each
  // missing or stale full-text index, with its ledger row. A table that the
  // transaction replaced or rebuilt lost its full-text index, so the step
  // reads the catalog again after the commit. Inside the lock, it makes an
  // object only when it still does not fit, as apply reads the ledger again
  // inside its transaction (ADR 0014).
  async #makeFullText(
    queryable: Pick<SqlServerQueryable, 'query'>,
    options: { readonly signal?: AbortSignal },
  ): Promise<void> {
    const fullText = this.#statements.filter(
      (statement): statement is FullTextStatement => !inTransaction(statement),
    );
    if (fullText.length === 0) return;
    const drifts = this.#drifts(await this.#readAll(queryable, options));
    const ordered = [
      ...fullText.filter(({ kind }) => kind === 'fulltext catalog'),
      ...fullText.filter(({ kind }) => kind === 'fulltext index'),
    ];
    for (const statement of ordered) {
      if (!drifts.has(statement)) continue;
      const [present, drop] =
        statement.kind === 'fulltext catalog'
          ? [
              'EXISTS (SELECT 1 FROM sys.fulltext_catalogs WHERE name = @object)',
              `DROP FULLTEXT CATALOG ${quoteIdentifier(statement.name)}`,
            ]
          : [
              `EXISTS (SELECT 1 FROM sys.fulltext_indexes WHERE object_id = OBJECT_ID(@object, N'U'))`,
              `DROP FULLTEXT INDEX ON ${qualify(statement.table)}`,
            ];
      const merge = ledgerMerge(this.#ledger, this.#name, [statement]);
      await queryable.query(
        underSessionLock(
          `IF NOT (${present}) OR NOT EXISTS (SELECT 1 FROM ${this.#ledger} WHERE kind = @k0 AND name = @n0 AND checksum = @c0)
BEGIN
  IF ${present} EXEC sys.sp_executesql @drop;
  EXEC sys.sp_executesql @statement;
  ${merge.sql}
END`,
        ),
        {
          ...merge.parameters,
          object:
            statement.kind === 'fulltext catalog'
              ? statement.name
              : qualify(statement.table),
          drop,
          statement: statement.statement,
        },
        options,
      );
    }
  }

  // The declared objects, whether the catalog lists each one, the checksum
  // and the owner of its ledger row, and the leftovers, in one query.
  async #readAll(
    queryable: Pick<SqlServerQueryable, 'query'>,
    options: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]> {
    try {
      return await this.#read(queryable, 'owner', options, true);
    } catch (error) {
      // A ledger that a version before the owner wrote has no owner column
      // (207), so it shows no leftover; a database with no ledger (208) has
      // none either.
      if (error instanceof SqlServerColumnNotFoundError)
        return this.#read(queryable, 'checksum', options);
      if (error instanceof SqlServerTableDoesNotExistError)
        return this.#read(queryable, 'none', options);
      throw error;
    }
  }

  // apply refuses, before any change, a declared object that another name
  // owns.
  #refuseOthers(rows: readonly Record<string, unknown>[]): void {
    refuseOthers(
      this.#name,
      rows.flatMap((row) => {
        const statement = this.#statements[Number(row.position)];
        return statement === undefined
          ? []
          : [
              {
                qualified: statement.qualified,
                kind: statement.kind,
                owner: row.owner,
              },
            ];
      }),
    );
  }

  // One query: the declared objects, whether the catalog lists each one, and
  // the checksum and the owner of its ledger row when the ledger is read.
  async #read(
    queryable: Pick<SqlServerQueryable, 'query'>,
    ledger: 'none' | 'checksum' | 'owner',
    options: { readonly signal?: AbortSignal },
    leftovers = false,
  ): Promise<readonly SqlServerRow[]> {
    if (this.#statements.length === 0) return [];
    const values = this.#statements.map(
      (_, index) =>
        `(@i${index}, @k${index}, @s${index}, @n${index}, @t${index}, @q${index}, @y${index})`,
    );
    const parameters = Object.fromEntries(
      this.#statements.flatMap(
        (statement, index): [string, SqlServerParameters[string]][] => {
          const [schema, name, table] = catalogColumns(statement);
          return [
            [`i${index}`, index],
            [`k${index}`, statement.kind],
            [`s${index}`, schema],
            [`n${index}`, name],
            [`t${index}`, table],
            [`q${index}`, statement.qualified],
            [`y${index}`, TYPES[statement.kind]],
          ];
        },
      ),
    );
    const columns =
      '(position, kind, [schema], name, [table], qualified, types)';
    const declared = `SELECT d.position, ${PRESENT} AS present, ${DISABLED} AS disabled, ${ledger === 'none' ? 'CAST(NULL AS char(64))' : 'l.checksum'} AS recorded, ${ledger === 'owner' ? 'l.owner' : `CAST(NULL AS nvarchar(${OWNER_CHARACTERS}))`} AS owner`;
    const join =
      ledger === 'none'
        ? ''
        : `LEFT JOIN ${this.#ledger} AS l ON l.kind = d.kind AND l.name = d.qualified`;
    if (!leftovers)
      return queryable.query(
        `${declared}
FROM (VALUES ${values.join(', ')}) AS d ${columns}
${join}
ORDER BY d.position`,
        parameters,
        options,
      );
    // The leftovers in the same query: each row that the name owns, that no
    // statement names, and whose object the catalog stores (#7155).
    return queryable.query(
      `WITH d ${columns} AS (SELECT * FROM (VALUES ${values.join(', ')}) AS v ${columns})
${declared}, CAST(NULL AS nvarchar(20)) AS leftover_kind, CAST(NULL AS nvarchar(400)) AS leftover_name
FROM d
${join}
UNION ALL
SELECT NULL, NULL, NULL, NULL, NULL, l.kind, l.name
FROM ${this.#ledger} AS l
CROSS APPLY (${CATALOG_OBJECT}) AS x
WHERE l.owner = @owner AND NOT EXISTS (SELECT 1 FROM d WHERE d.kind = l.kind AND d.qualified = l.name)
ORDER BY 1, 6, 7`,
      { ...parameters, owner: this.#name },
      options,
    );
  }

  // A declared schema has only its name, so it is missing or it fits. Each
  // other object fits when it exists and its ledger row has its checksum, and
  // a trigger when it is enabled too.
  #drifts(
    rows: readonly Record<string, unknown>[],
  ): ReadonlyMap<DeclaredStatement, ObjectDrift> {
    const drifts = new Map<DeclaredStatement, ObjectDrift>();
    for (const row of rows) {
      const statement = this.#statements[Number(row.position)];
      if (statement === undefined) continue;
      if (row.present !== 1) drifts.set(statement, 'missing');
      else if (
        statement.kind !== 'schema' &&
        (row.recorded !== statement.checksum || row.disabled === 1)
      )
        drifts.set(statement, 'stale');
    }
    return drifts;
  }

  #report(
    drifts: ReadonlyMap<DeclaredStatement, ObjectDrift>,
    leftovers: readonly Leftover[] = [],
  ): DriftReport {
    const objects = this.#statements.flatMap((statement): DriftedObject[] => {
      const drift = drifts.get(statement);
      return drift === undefined
        ? []
        : [{ name: statement.qualified, kind: statement.kind, drift }];
    });
    if (objects.length === 0) return { drift: 'fits', objects, leftovers };
    const none =
      objects.length === this.#statements.length &&
      objects.every(({ drift }) => drift === 'missing');
    return { drift: none ? 'missing' : 'stale', objects, leftovers };
  }
}

// A module of the catalog, with the SET options it was made under, which
// its text needs when it runs again.
type Module = {
  readonly definition: string;
  readonly ansiNulls: boolean;
  readonly quotedIdentifier: boolean;
};

type View = Module & {
  readonly object: CatalogName;
  readonly depth: number;
  readonly schemaBound: boolean;
};

// The views that #dropBound drops.
function droppedByBound(views: readonly View[]): CatalogName[] {
  return views
    .filter(({ schemaBound }) => schemaBound)
    .map(({ object }) => object);
}

type ForeignKey = {
  readonly table: CatalogName;
  readonly name: string;
  readonly definition: string;
  readonly disabled: boolean;
};

// What the catalog has on one table before apply drops it or renames it away.
type Capture = {
  readonly views: readonly View[];
  readonly foreignKeys: readonly ForeignKey[];
  readonly constraints: readonly string[];
  readonly key: readonly string[];
};

// One apply, inside the transaction and the lock: it works on the stale and
// the missing objects, in the order of the declaration (ADR 0012), and gives
// each declared object that it made. Each batch runs with XACT_ABORT on, so
// an error rolls the whole transaction back.
class Application {
  readonly #queryable: Pick<SqlServerQueryable, 'query'>;
  readonly #statements: readonly TransactionalStatement[];
  readonly #drifts: Map<TransactionalStatement, ObjectDrift>;
  readonly #rows: Rows;
  readonly #queryOptions: { readonly signal?: AbortSignal };
  readonly #made = new Set<TransactionalStatement>();
  // The views that are not schema-bound and read an object that remove
  // dropped: refresh runs sp_refreshview on each.
  readonly #stale: View[] = [];
  // The declared triggers that apply dropped with their table or their view.
  // The run loop makes each at its own place, after the old table of a
  // rebuild, which holds the trigger's name in the schema, is gone (#7060).
  readonly #pending = new Set<TransactionalStatement>();
  readonly #temporary = randomBytes(6).toHex();
  #renamed = 0;
  // The removed tables, and the routines and sequences that go after them,
  // which wait until run has rebuilt the declared tables (#7156).
  #late: {
    readonly tables: readonly CatalogName[];
    readonly functions: readonly CatalogName[];
    readonly procedures: readonly CatalogName[];
    readonly sequences: readonly CatalogName[];
  } = { tables: [], functions: [], procedures: [], sequences: [] };

  constructor(
    queryable: Pick<SqlServerQueryable, 'query'>,
    statements: readonly TransactionalStatement[],
    drifts: Map<TransactionalStatement, ObjectDrift>,
    rows: Rows,
    queryOptions: { readonly signal?: AbortSignal },
  ) {
    this.#queryable = queryable;
    this.#statements = statements;
    this.#drifts = drifts;
    this.#rows = rows;
    this.#queryOptions = queryOptions;
  }

  async run(): Promise<ReadonlySet<TransactionalStatement>> {
    for (const statement of this.#statements) {
      if (this.#pending.has(statement)) {
        await this.#make(statement);
        continue;
      }
      if (this.#made.has(statement)) continue;
      const drift = this.#drifts.get(statement);
      if (drift === 'missing') await this.#make(statement);
      else if (drift === 'stale') await this.#replace(statement);
    }
    return this.#made;
  }

  // Drops each index on a declared table and each DML trigger on a declared
  // table or view that the declaration does not name, the triggers first. The
  // index of a PRIMARY KEY or a UNIQUE constraint, and an index that the
  // CREATE TABLE names, are the table's. A trigger that SQL Server ships
  // stays, and a DDL trigger is on no table. One that another declaration
  // owns in the ledger stays. One query reads both.
  async dropUndeclared(
    ledger: { readonly ledger: string; readonly owner: string } | undefined,
  ): Promise<(readonly [kind: string, qualified: string])[]> {
    const others = (kind: string, name: string) =>
      ledger === undefined
        ? ''
        : `\n  AND NOT EXISTS (SELECT 1 FROM ${ledger.ledger} AS o WHERE o.owner <> @owner AND o.kind = N'${kind}' AND o.name = ${name})`;
    const tables = this.#statements.filter(
      (statement) => statement.kind === 'table',
    );
    const found = await this.query(
      `SELECT 0 AS [order], N'trigger' AS kind, d.[schema], d.name AS [table], t.name
FROM OPENJSON(@relations) WITH ([schema] sysname '$[0]', name sysname '$[1]') AS d
JOIN sys.triggers AS t ON t.parent_class = 1 AND t.parent_id = OBJECT_ID(QUOTENAME(d.[schema]) + N'.' + QUOTENAME(d.name))
WHERE t.is_ms_shipped = 0${others('trigger', "d.[schema] + N'.' + t.name")}
UNION ALL
SELECT 1, N'index', d.[schema], d.name, i.name
FROM OPENJSON(@tables) WITH ([schema] sysname '$[0]', name sysname '$[1]') AS d
JOIN sys.indexes AS i ON i.object_id = OBJECT_ID(QUOTENAME(d.[schema]) + N'.' + QUOTENAME(d.name), N'U')
WHERE i.type > 0 AND i.is_primary_key = 0 AND i.is_unique_constraint = 0 AND i.is_hypothetical = 0${others('index', "d.[schema] + N'.' + d.name + N'.' + i.name")}
ORDER BY 1, 3, 4, 5`,
      {
        relations: JSON.stringify(
          this.#statements
            .filter(({ kind }) => kind === 'table' || kind === 'view')
            .map(({ object }) => [object.schema, object.name]),
        ),
        tables: JSON.stringify(
          tables.map(({ object }) => [object.schema, object.name]),
        ),
        ...(ledger === undefined ? {} : { owner: ledger.owner }),
      },
    );
    const dropped: (readonly [kind: string, qualified: string])[] = [];
    for (const row of found) {
      const table = { schema: String(row.schema), name: String(row.table) };
      const name = String(row.name);
      if (row.kind === 'trigger') {
        const trigger = { schema: table.schema, name };
        if (
          !this.#statements.some(
            (statement) =>
              statement.kind === 'trigger' &&
              sameName(statement.object, trigger) &&
              sameName(statement.table, table),
          )
        ) {
          await this.query(`DROP TRIGGER ${qualify(trigger)}`);
          dropped.push(['trigger', `${trigger.schema}.${trigger.name}`]);
        }
      } else if (
        !this.#declaresIndex(table, name) &&
        !tables.some(
          (statement) =>
            sameName(statement.object, table) &&
            statement.indexes.includes(name),
        )
      ) {
        await this.query(
          `DROP INDEX ${quoteIdentifier(name)} ON ${qualify(table)}`,
        );
        dropped.push(['index', `${table.schema}.${table.name}.${name}`]);
      }
    }
    return dropped;
  }

  // Drops each object that the declaration owns and no longer names (ADR
  // 0002). With rows: 'keep', a table with rows makes apply refuse first. A
  // schema stays. A declared schema-bound view that reads a dropped object
  // goes first, and run makes it from its statement; a view that is not
  // schema-bound gets refresh. Any other object that depends on one makes
  // the DROP fail with the error of the database.
  async remove(removed: readonly Removed[]): Promise<void> {
    const present = (kind: string) =>
      removed.flatMap(({ kind: rowKind, object, table }) =>
        rowKind === kind && object !== null ? [{ object, table }] : [],
      );
    const tables = present('table').map(({ object }) => object);
    if (this.#rows === 'keep') {
      const full: RemovedTable[] = [];
      for (const table of tables) {
        // The lock keeps the table as counted until the transaction ends.
        const [counted] = await this.query(
          `SELECT COUNT_BIG(*) AS [rows] FROM ${qualify(table)} WITH (TABLOCKX, HOLDLOCK)`,
        );
        const rows = Number(counted?.rows);
        if (rows > 0)
          full.push({
            name: `${table.schema}.${table.name}`,
            kind: 'table',
            drift: 'removed',
            rows,
          });
      }
      if (full.length > 0) throw new SchemaDriftError(full);
    }
    const views = present('view').map(({ object }) => object);
    const functions = present('function').map(({ object }) => object);
    const gone = [...tables, ...views, ...functions];
    const read: View[] = [];
    for (const object of gone) read.push(...(await this.#dependents(object)));
    const dependents = merged(read).filter(
      ({ object }) =>
        !gone.some((removedObject) => sameName(removedObject, object)),
    );
    const bound = dependents.filter(
      ({ object, schemaBound }) =>
        schemaBound &&
        this.#statements.some(
          (statement) =>
            statement.kind === 'view' && sameName(statement.object, object),
        ),
    );
    for (const view of bound) {
      const statement = this.#statements.find(
        (candidate) =>
          candidate.kind === 'view' && sameName(candidate.object, view.object),
      );
      if (statement !== undefined) this.#drifts.set(statement, 'missing');
    }
    this.#dropped(bound.map(({ object }) => object));
    this.#stale.push(...dependents.filter(({ schemaBound }) => !schemaBound));
    for (const { object } of present('trigger'))
      await this.query(`DROP TRIGGER ${qualify(object)}`);
    for (const view of bound.toReversed())
      await this.query(`DROP VIEW ${qualify(view.object)}`);
    for (const view of await this.#ordered(views))
      await this.query(`DROP VIEW ${qualify(view)}`);
    for (const { object, table } of present('index'))
      if (table !== null)
        await this.query(
          `DROP INDEX ${quoteIdentifier(object.name)} ON ${qualify({ schema: object.schema, name: table })}`,
        );
    // A removed table goes after run, so that a declared table that referred
    // to it is rebuilt without the reference first, as a schema compare drops
    // a foreign key before the table it references (#7156). One whose name a
    // declared object takes goes now, before its CREATE.
    const reused = (object: CatalogName) =>
      this.#statements.some(
        (statement) =>
          statement.kind !== 'trigger' && sameName(statement.object, object),
      );
    for (const table of await this.#ordered(tables.filter(reused)))
      await this.query(`DROP TABLE ${qualify(table)}`);
    this.#late = {
      tables: tables.filter((table) => !reused(table)),
      functions,
      procedures: present('procedure').map(({ object }) => object),
      sequences: present('sequence').map(({ object }) => object),
    };
  }

  async removeLate(): Promise<void> {
    const { tables, functions, procedures, sequences } = this.#late;
    for (const table of await this.#ordered(tables))
      await this.query(`DROP TABLE ${qualify(table)}`);
    // A function that a dropped table's default or check calls goes after
    // the table.
    for (const routine of await this.#ordered(functions))
      await this.query(`DROP FUNCTION ${qualify(routine)}`);
    for (const object of procedures)
      await this.query(`DROP PROCEDURE ${qualify(object)}`);
    for (const object of sequences)
      await this.query(`DROP SEQUENCE ${qualify(object)}`);
    this.#late = { tables: [], functions: [], procedures: [], sequences: [] };
  }

  // Runs sp_refreshview on each view that read an object that remove
  // dropped and that is not schema-bound.
  async refresh(): Promise<void> {
    for (const view of this.#stale)
      await this.query('EXEC sys.sp_refreshview @name', {
        name: qualify(view.object),
      });
  }

  // The objects, each that refers to another of them first: a view that
  // reads another, a table whose foreign key refers to another.
  async #ordered(objects: readonly CatalogName[]): Promise<CatalogName[]> {
    if (objects.length < 2) return [...objects];
    const edges = await this.query(
      `SELECT CONVERT(int, r.[key]) AS referencing, CONVERT(int, t.[key]) AS referenced
FROM OPENJSON(@objects) AS r JOIN OPENJSON(@objects) AS t ON r.[key] <> t.[key]
WHERE EXISTS (SELECT 1 FROM sys.sql_expression_dependencies AS d WHERE d.referencing_id = OBJECT_ID(r.value) AND d.referenced_id = OBJECT_ID(t.value))
  OR EXISTS (SELECT 1 FROM sys.foreign_keys AS k WHERE k.parent_object_id = OBJECT_ID(r.value) AND k.referenced_object_id = OBJECT_ID(t.value))`,
      { objects: JSON.stringify(objects.map(qualify)) },
    );
    const order: CatalogName[] = [];
    const visited = new Set<number>();
    const visit = (index: number): void => {
      if (visited.has(index)) return;
      visited.add(index);
      for (const { referencing, referenced } of edges)
        if (referenced === index) visit(Number(referencing));
      const object = objects[index];
      if (object !== undefined) order.push(object);
    };
    for (const index of objects.keys()) visit(index);
    return order;
  }

  query(
    sql: string,
    parameters: SqlServerParameters = {},
  ): Promise<readonly SqlServerRow[]> {
    return this.#queryable.query(
      `SET XACT_ABORT ON;\n${sql}`,
      parameters,
      this.#queryOptions,
    );
  }

  async #replace(statement: TransactionalStatement): Promise<void> {
    const name = qualify(statement.object);
    switch (statement.kind) {
      case 'table':
        await this.#tables(
          this.#rows === 'keep'
            ? [statement]
            : await this.#referring(statement),
        );
        return;
      case 'view':
        await this.#view(statement);
        return;
      case 'sequence':
        await this.#sequence(statement);
        return;
      case 'index':
        await this.query(
          `DROP INDEX ${quoteIdentifier(statement.object.name)} ON ${qualify(statement.table)}`,
        );
        break;
      case 'function':
        await this.#function(statement);
        return;
      case 'procedure':
        await this.query(`DROP PROCEDURE ${name}`);
        break;
      case 'trigger':
        await this.query(`DROP TRIGGER ${name}`);
        break;
      case 'schema':
        // A declared schema has only its name: it is missing or it fits.
        return;
    }
    await this.#make(statement);
  }

  // The stale table, and each declared table that refers to one of them, so
  // no kept row refers to a row that is gone (rows: 'replace').
  async #referring(
    table: TransactionalStatement,
  ): Promise<TransactionalStatement[]> {
    const group = [table];
    for (let index = 0; index < group.length; index += 1) {
      const referred = group[index];
      if (referred === undefined) break;
      const referrers = await this.query(
        `SELECT s.name AS [schema], o.name
FROM sys.foreign_keys AS k
JOIN sys.objects AS o ON o.object_id = k.parent_object_id
JOIN sys.schemas AS s ON s.schema_id = o.schema_id
WHERE k.referenced_object_id = OBJECT_ID(@table) AND k.parent_object_id <> k.referenced_object_id`,
        { table: qualify(referred.object) },
      );
      for (const referrer of referrers) {
        const declaredTable = this.#statements.find(
          (statement) =>
            statement.kind === 'table' &&
            sameName(catalogName(referrer), statement.object),
        );
        if (declaredTable !== undefined && !group.includes(declaredTable))
          group.push(declaredTable);
      }
    }
    return group.toSorted(
      (a, b) => this.#statements.indexOf(a) - this.#statements.indexOf(b),
    );
  }

  // Replaces (rows: 'replace') or rebuilds (rows: 'keep') each table of the
  // group, and makes again what depends on them (ADR 0012).
  async #tables(group: readonly TransactionalStatement[]): Promise<void> {
    const captures: Capture[] = [];
    for (const table of group) captures.push(await this.#capture(table.object));
    const views = merged(captures.flatMap(({ views }) => views));
    const foreignKeys = captures
      .flatMap(({ foreignKeys }) => foreignKeys)
      .filter(
        ({ table }) => !group.some(({ object }) => sameName(table, object)),
      );
    await this.#dropBound(views);
    this.#dropped([
      ...droppedByBound(views),
      ...group.map(({ object }) => object),
    ]);
    for (const { table, name } of foreignKeys)
      await this.query(
        `ALTER TABLE ${qualify(table)} DROP CONSTRAINT ${quoteIdentifier(name)}`,
      );
    const kept = new Map<TransactionalStatement, CatalogName>();
    if (this.#rows === 'keep')
      for (const [index, table] of group.entries()) {
        const capture = captures[index];
        if (capture === undefined) continue;
        // The old table and its constraints go away first, so each name
        // that the statement makes is free (ADR 0012). An index name is
        // unique only in its table, so the indexes keep theirs.
        const old = { schema: table.object.schema, name: this.#away() };
        await this.#rename(table.object, old.name);
        for (const constraint of capture.constraints)
          await this.#rename(
            { schema: table.object.schema, name: constraint },
            this.#away(),
          );
        kept.set(table, old);
      }
    else
      for (const table of group.toReversed())
        await this.query(`DROP TABLE ${qualify(table.object)}`);
    for (const table of group) await this.#make(table);
    for (const [index, table] of group.entries()) {
      const old = kept.get(table);
      const capture = captures[index];
      if (old === undefined || capture === undefined) continue;
      await this.#copy(table.object, old, capture.key);
      await this.query(`DROP TABLE ${qualify(old)}`);
    }
    for (const table of group) {
      for (const statement of this.#statements)
        if (
          statement.kind === 'index' &&
          sameName(statement.table, table.object)
        )
          await this.#make(statement);
    }
    for (const { table, name, definition, disabled } of foreignKeys) {
      await this.query(
        `ALTER TABLE ${qualify(table)} WITH CHECK ADD CONSTRAINT ${quoteIdentifier(name)} ${definition}`,
      );
      if (disabled)
        await this.query(
          `ALTER TABLE ${qualify(table)} NOCHECK CONSTRAINT ${quoteIdentifier(name)}`,
        );
    }
    await this.#views(views);
  }

  // Copies the columns that both tables have, by name, in the order of the
  // old table's primary key, with the stored values of an identity column.
  // SQL Server moves the identity past the largest value that it inserts.
  async #copy(
    table: CatalogName,
    old: CatalogName,
    key: readonly string[],
  ): Promise<void> {
    const columns = await this.query(
      `SELECT n.name, n.is_identity AS [identity]
FROM sys.columns AS n
JOIN sys.columns AS o ON o.object_id = OBJECT_ID(@old) AND o.name = n.name
WHERE n.object_id = OBJECT_ID(@table) AND n.is_computed = 0 AND n.generated_always_type = 0 AND n.system_type_id <> 189
ORDER BY n.column_id`,
      { table: qualify(table), old: qualify(old) },
    );
    if (columns.length === 0) return;
    const names = columns
      .map(({ name }) => quoteIdentifier(String(name)))
      .join(', ');
    const order =
      key.length === 0
        ? ''
        : ` ORDER BY ${key.map(quoteIdentifier).join(', ')}`;
    const insert = `INSERT INTO ${qualify(table)} (${names}) SELECT ${names} FROM ${qualify(old)}${order};`;
    await this.query(
      columns.some(({ identity }) => identity === true)
        ? `SET IDENTITY_INSERT ${qualify(table)} ON;\n${insert}\nSET IDENTITY_INSERT ${qualify(table)} OFF;`
        : insert,
    );
  }

  // A stale view is dropped with the schema-bound views that read it, made
  // from its statement, and the views that read it are made again or
  // refreshed.
  async #view(view: TransactionalStatement): Promise<void> {
    const views = await this.#dependents(view.object);
    await this.#dropBound(views);
    await this.query(`DROP VIEW ${qualify(view.object)}`);
    this.#dropped([...droppedByBound(views), view.object]);
    await this.#make(view);
    await this.#views(views);
  }

  // A stale function is dropped after the schema-bound views that call it,
  // made from its statement, and the views that call it are made again or
  // refreshed (ADR 0018).
  async #function(routine: TransactionalStatement): Promise<void> {
    const views = await this.#dependents(routine.object);
    await this.#dropBound(views);
    this.#dropped(droppedByBound(views));
    await this.query(`DROP FUNCTION ${qualify(routine.object)}`);
    await this.#make(routine);
    await this.#views(views);
  }

  // A stale sequence is made from its statement. With rows: 'keep', it
  // keeps its last value: its next value follows the last one given.
  async #sequence(sequence: TransactionalStatement): Promise<void> {
    const name = qualify(sequence.object);
    const [last] =
      this.#rows === 'keep'
        ? await this.query(
            `SELECT CONVERT(nvarchar(60), last_used_value) AS value FROM sys.sequences WHERE object_id = OBJECT_ID(@name)`,
            { name },
          )
        : [];
    await this.query(`DROP SEQUENCE ${name}`);
    await this.#make(sequence);
    if (typeof last?.value === 'string')
      await this.query(
        `DECLARE @restart nvarchar(max) = N'ALTER SEQUENCE ${name.replaceAll("'", "''")} RESTART WITH '
  + CONVERT(nvarchar(60), CONVERT(decimal(38, 0), @last) + (SELECT CONVERT(decimal(38, 0), increment) FROM sys.sequences WHERE object_id = OBJECT_ID(@name)));
EXEC sys.sp_executesql @restart;`,
        { name, last: last.value },
      );
  }

  // Drops the schema-bound views among the views, the views that read
  // others first. SQL Server refuses to drop or rename what they read
  // (errors 3729, 15336); a view that is not schema-bound stays.
  async #dropBound(views: readonly View[]): Promise<void> {
    for (const view of views.toReversed())
      if (view.schemaBound)
        await this.query(`DROP VIEW ${qualify(view.object)}`);
  }

  // Makes each dropped view again, the views that others read first: a
  // declared view from its statement, any other view from its definition.
  // Each view that is not schema-bound gets sp_refreshview.
  async #views(views: readonly View[]): Promise<void> {
    for (const view of views) {
      if (!view.schemaBound) {
        await this.query('EXEC sys.sp_refreshview @name', {
          name: qualify(view.object),
        });
        continue;
      }
      const statement = this.#statements.find(
        (candidate) =>
          candidate.kind === 'view' && sameName(view.object, candidate.object),
      );
      if (statement !== undefined) await this.#make(statement);
      else await this.#module(view);
    }
  }

  async #capture(table: CatalogName): Promise<Capture> {
    const name = qualify(table);
    const foreignKeys = await this.query(
      `SELECT s.name AS [schema], o.name, k.name AS [constraint], k.is_disabled AS disabled,
  k.delete_referential_action_desc AS on_delete, k.update_referential_action_desc AS on_update,
  pc.name AS [column], rc.name AS referenced
FROM sys.foreign_keys AS k
JOIN sys.objects AS o ON o.object_id = k.parent_object_id
JOIN sys.schemas AS s ON s.schema_id = o.schema_id
JOIN sys.foreign_key_columns AS fc ON fc.constraint_object_id = k.object_id
JOIN sys.columns AS pc ON pc.object_id = fc.parent_object_id AND pc.column_id = fc.parent_column_id
JOIN sys.columns AS rc ON rc.object_id = fc.referenced_object_id AND rc.column_id = fc.referenced_column_id
WHERE k.referenced_object_id = OBJECT_ID(@table) AND k.parent_object_id <> k.referenced_object_id
ORDER BY s.name, o.name, k.name, fc.constraint_column_id`,
      { table: name },
    );
    const constraints = await this.query(
      `SELECT name FROM sys.objects WHERE parent_object_id = OBJECT_ID(@table) AND type IN ('PK', 'UQ', 'D', 'C', 'F', 'EC') ORDER BY name`,
      { table: name },
    );
    const key = await this.query(
      `SELECT c.name
FROM sys.indexes AS i
JOIN sys.index_columns AS ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
JOIN sys.columns AS c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
WHERE i.object_id = OBJECT_ID(@table) AND i.is_primary_key = 1 AND ic.key_ordinal > 0
ORDER BY ic.key_ordinal`,
      { table: name },
    );
    return {
      views: await this.#dependents(table),
      foreignKeys: grouped(foreignKeys, ({ schema, name, constraint }) =>
        [schema, name, constraint].join('.'),
      ).map((columns) => {
        const [first] = columns;
        const action = (value: unknown) => String(value).replaceAll('_', ' ');
        return {
          table: catalogName(first ?? {}),
          name: String(first?.constraint),
          disabled: first?.disabled === true,
          definition: `FOREIGN KEY (${columns.map(({ column }) => quoteIdentifier(String(column))).join(', ')}) REFERENCES ${name} (${columns.map(({ referenced }) => quoteIdentifier(String(referenced))).join(', ')}) ON DELETE ${action(first?.on_delete)} ON UPDATE ${action(first?.on_update)}`,
        };
      }),
      constraints: constraints.map(({ name }) => String(name)),
      key: key.map(({ name }) => String(name)),
    };
  }

  // The views that read the object or call it, and the views that read
  // those, the views that others read first.
  async #dependents(object: CatalogName): Promise<View[]> {
    const rows = await this.query(
      `WITH dependents (id, depth) AS (
  SELECT d.referencing_id, 1
  FROM sys.sql_expression_dependencies AS d
  JOIN sys.views AS v ON v.object_id = d.referencing_id
  WHERE d.referenced_id = OBJECT_ID(@object)
  UNION ALL
  SELECT d.referencing_id, dependents.depth + 1
  FROM dependents
  JOIN sys.sql_expression_dependencies AS d ON d.referenced_id = dependents.id
  JOIN sys.views AS v ON v.object_id = d.referencing_id
  WHERE d.referencing_id <> dependents.id
)
SELECT s.name AS [schema], v.name, x.depth, m.definition, m.is_schema_bound AS bound,
  m.uses_ansi_nulls AS ansi_nulls, m.uses_quoted_identifier AS quoted_identifier
FROM (SELECT id, MAX(depth) AS depth FROM dependents GROUP BY id) AS x
JOIN sys.views AS v ON v.object_id = x.id
JOIN sys.schemas AS s ON s.schema_id = v.schema_id
JOIN sys.sql_modules AS m ON m.object_id = v.object_id
ORDER BY x.depth, s.name, v.name`,
      { object: qualify(object) },
    );
    return rows.map((row) => ({
      object: catalogName(row),
      depth: Number(row.depth),
      schemaBound: row.bound === true,
      ...module(row),
    }));
  }

  // The declared triggers on the relations that apply dropped or renamed
  // away go with them; the run loop makes each one again.
  #dropped(relations: readonly CatalogName[]): void {
    for (const statement of this.#statements)
      if (
        statement.kind === 'trigger' &&
        relations.some((relation) => sameName(relation, statement.table))
      )
        this.#pending.add(statement);
  }

  // Runs the text of a module of the catalog again, as its own batch and
  // with the SET options that it was made under.
  async #module({
    definition,
    ansiNulls,
    quotedIdentifier,
  }: Module): Promise<void> {
    await this.query(
      `SET ANSI_NULLS ${ansiNulls ? 'ON' : 'OFF'};
SET QUOTED_IDENTIFIER ${quotedIdentifier ? 'ON' : 'OFF'};
EXEC sys.sp_executesql @definition;`,
      { definition },
    );
  }

  async #rename(object: CatalogName, name: string): Promise<void> {
    await this.query(
      `EXEC sys.sp_rename @objname = @object, @newname = @name, @objtype = N'OBJECT'`,
      { object: qualify(object), name },
    );
  }

  #declaresIndex(table: CatalogName, name: string): boolean {
    return this.#statements.some(
      (statement) =>
        statement.kind === 'index' &&
        sameName(statement.table, table) &&
        statement.object.name === name,
    );
  }

  #away(): string {
    this.#renamed += 1;
    return `zukhruf_schema_drift_${this.#temporary}_${this.#renamed}`;
  }

  // CREATE VIEW, FUNCTION, PROCEDURE and SCHEMA must be the only statement
  // of their batch, so each statement runs through sp_executesql.
  async #make(statement: TransactionalStatement): Promise<void> {
    await this.query('EXEC sys.sp_executesql @statement', {
      statement: statement.statement,
    });
    this.#made.add(statement);
    this.#pending.delete(statement);
  }
}

function catalogName(row: Record<string, unknown>): CatalogName {
  return { schema: String(row.schema), name: String(row.name) };
}

function module(row: Record<string, unknown>): Module {
  return {
    definition: String(row.definition),
    ansiNulls: row.ansi_nulls === true,
    quotedIdentifier: row.quoted_identifier === true,
  };
}

// The rows of each key, in the order of their first row.
function grouped(
  rows: readonly Record<string, unknown>[],
  key: (row: Record<string, unknown>) => string,
): Record<string, unknown>[][] {
  return [...Map.groupBy(rows, key).values()];
}

// The views of several tables, each once, at its deepest place.
function merged(views: readonly View[]): View[] {
  const deepest = new Map<string, View>();
  for (const view of views) {
    const key = qualify(view.object);
    const known = deepest.get(key);
    if (known === undefined || known.depth < view.depth) deepest.set(key, view);
  }
  return [...deepest.values()].toSorted((a, b) => a.depth - b.depth);
}
