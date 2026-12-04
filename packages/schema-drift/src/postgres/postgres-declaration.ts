import { randomBytes } from 'node:crypto';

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
  type DeclaredComment,
  type DeclaredObject,
  type DeclaredStatement,
  type DeclaredTrigger,
  declared,
} from './postgres-statement.ts';

export type SignalOption = { readonly signal?: AbortSignal };

/**
 * The port through which the declaration sends its SQL: the host writes it
 * over its own driver. The parameters are positional, `$1` for the first.
 * `transaction(work)` runs the work on one connection in one transaction.
 * The work never goes on after a failed query, so the session may end the
 * transaction on any failed query (#7010).
 * A copy of the PostgresSession of @zukhruf/checkpoint
 * (docs/copied-session-ports.md).
 */
export type PostgresSession = {
  query(
    sql: string,
    parameters: readonly unknown[],
    options?: SignalOption,
  ): Promise<readonly Record<string, unknown>[]>;
  transaction(work: (session: PostgresSession) => Promise<void>): Promise<void>;
};

type ObjectDrift = 'missing' | 'stale';

// The key of the lock of the package: the first 8 bytes of the SHA-256 of
// '@zukhruf/schema-drift' (48fe45db10fc03c1), as a signed bigint (ADR 0014).
const LOCK = '5259718222000423873';
const LEDGER = 'zukhruf_schema_drift';

// The relkind of pg_class that each kind of relation has.
const RELKINDS: Readonly<
  Record<DeclaredObject['kind'] | DeclaredTrigger['kind'], string>
> = {
  table: 'rp',
  index: 'iI',
  view: 'v',
  sequence: 'S',
  function: '',
  procedure: '',
  trigger: '',
  schema: '',
};

// The types of the columns of the VALUES list of #read: position, then kind,
// schema, name, qualified, relkinds, target, attribute and the table of a
// trigger.
const DECLARED_COLUMN_TYPES = [
  'int',
  'text',
  'text',
  'text',
  'text',
  'text',
  'text',
  'text',
  'text',
] as const;

// The relkinds whose columns a declaration describes: a table or a view.
const COLUMN_RELKINDS = 'rpv';

// The triggers of the catalog that a row of d declares. An internal trigger
// is the one of a foreign key or of a deferred constraint.
const TRIGGER = `SELECT FROM pg_catalog.pg_trigger AS t JOIN pg_catalog.pg_class AS c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = d.schema AND c.relname = d.table AND t.tgname = d.name AND NOT t.tgisinternal`;

// Whether the catalog lists the object of each row of d.
const PRESENT = `CASE d.kind
  WHEN 'trigger' THEN EXISTS (${TRIGGER})
  WHEN 'schema' THEN EXISTS (SELECT FROM pg_catalog.pg_namespace AS n WHERE n.nspname = d.name)
  WHEN 'function' THEN EXISTS (SELECT FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace WHERE n.nspname = d.schema AND p.proname = d.name AND p.prokind = 'f')
  WHEN 'procedure' THEN EXISTS (SELECT FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace WHERE n.nspname = d.schema AND p.proname = d.name AND p.prokind = 'p')
  WHEN 'comment' THEN EXISTS (SELECT FROM pg_catalog.pg_description AS x WHERE (x.classoid, x.objoid, x.objsubid) IN (
    SELECT 'pg_catalog.pg_namespace'::pg_catalog.regclass, n.oid, 0 FROM pg_catalog.pg_namespace AS n WHERE d.target = 'schema' AND n.nspname = d.name
    UNION ALL
    SELECT 'pg_catalog.pg_proc'::pg_catalog.regclass, p.oid, 0 FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = d.schema AND p.proname = d.name AND p.prokind::text = CASE d.target WHEN 'function' THEN 'f' WHEN 'procedure' THEN 'p' END
    UNION ALL
    SELECT 'pg_catalog.pg_class'::pg_catalog.regclass, c.oid, COALESCE(a.attnum::int, 0) FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid AND a.attname = d.attribute AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname = d.schema AND c.relname = d.name AND pg_catalog.strpos(d.relkinds, c.relkind::text) > 0 AND (d.attribute IS NULL) = (a.attnum IS NULL)))
  ELSE EXISTS (SELECT FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname = d.schema AND c.relname = d.name AND pg_catalog.strpos(d.relkinds, c.relkind::text) > 0)
END`;

// Whether a declared trigger is disabled: its statement makes it enabled, so
// a disabled one is stale, as sqlpackage's IgnoreDmlTriggerState=False has it.
const DISABLED = `d.kind = 'trigger' AND EXISTS (${TRIGGER} AND t.tgenabled = 'D')`;

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function qualify({ schema, name }: CatalogName): string {
  return `${quote(schema)}.${quote(name)}`;
}

function sameName(a: CatalogName | undefined, b: CatalogName): boolean {
  return a?.schema === b.schema && a.name === b.name;
}

// A ledger row that the declaration owns and no longer names, with the
// names of its object as the catalog has them, or null when the catalog does
// not list it.
type Removed = {
  readonly kind: string;
  readonly name: string;
  readonly object: CatalogName | null;
  /** The table of a trigger. */
  readonly table: CatalogName | null;
};

// The relkinds of pg_class of each kind that a ledger row names.
const LEDGER_RELKINDS = `CASE l.kind WHEN 'table' THEN 'rp' WHEN 'index' THEN 'iI' WHEN 'view' THEN 'v' WHEN 'sequence' THEN 'S' END`;

// The declared objects as rows of (kind, name): $2 the kinds, $3 the names.
const NAMED = `SELECT * FROM ROWS FROM (pg_catalog.unnest($2::text[]), pg_catalog.unnest($3::text[]))`;

// The object in the catalog of the ledger row l: its schema, its name and,
// for a trigger, its table; no row when the catalog does not store it.
const CATALOG_OBJECT = `  SELECT n.nspname AS schema, c.relname AS object, NULL::name AS "table"
  FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE pg_catalog.concat_ws('.', n.nspname, c.relname) = l.name AND pg_catalog.strpos(${LEDGER_RELKINDS}, c.relkind::text) > 0
  UNION ALL
  SELECT n.nspname, p.proname, NULL
  FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
  WHERE pg_catalog.concat_ws('.', n.nspname, p.proname) = l.name AND p.prokind::text = CASE l.kind WHEN 'function' THEN 'f' WHEN 'procedure' THEN 'p' END
  UNION ALL
  SELECT n.nspname, t.tgname, c.relname
  FROM pg_catalog.pg_trigger AS t JOIN pg_catalog.pg_class AS c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE l.kind = 'trigger' AND pg_catalog.concat_ws('.', n.nspname, c.relname, t.tgname) = l.name AND NOT t.tgisinternal
  LIMIT 1`;

// One statement for the ledger rows of the declaration ($1): it deletes the
// rows that the declaration owns and does not name, and gives each with its
// object in the catalog; and it claims the rows of its objects that an older
// version wrote, with no owner, though nothing drifted.
const REMOVED = (ledger: string) => `WITH deleted AS (
  DELETE FROM ${ledger} AS l WHERE l.owner = $1 AND (l.kind, l.name) NOT IN (${NAMED})
  RETURNING l.kind, l.name
), claimed AS (
  UPDATE ${ledger} AS l SET owner = $1 WHERE l.owner IS NULL AND (l.kind, l.name) IN (${NAMED})
)
SELECT l.kind, l.name, x.schema, x.object, x."table"
FROM deleted AS l
LEFT JOIN LATERAL (
${CATALOG_OBJECT}
) AS x ON true
ORDER BY l.kind, l.name`;

// The error of a query with the SQLSTATE code.
function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

// The error of a query that names a table that does not exist.
function undefinedTable(error: unknown): boolean {
  return hasCode(error, '42P01');
}

/**
 * The tables, indexes, views, sequences, functions, procedures, triggers and
 * schemas that a package owns in a Postgres database, by the CREATE
 * statements that make them, one statement for each object. The constructor
 * reads the kind and the qualified name of each statement from its head (ADR
 * 0011), and the checksum of its tokens (ADR 0010). `drift` compares each
 * checksum with the ledger row of its object (ADR 0009); `apply` makes each
 * missing object and replaces or rebuilds each stale one (ADR 0012), in one
 * transaction under the lock of the package (ADR 0014).
 */
export class PostgresDeclaration {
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
   * its ledger row (ADR 0002).
   * ledgerSchema is the schema of the ledger table, as the catalog names it.
   * Default: 'public'.
   */
  constructor(
    statements: readonly string[],
    options: { readonly name: string; readonly ledgerSchema?: string },
  ) {
    this.#name = declarationName(options);
    this.statements = Object.freeze([...statements]);
    const read = this.statements.map(declared);
    const keys = new Set<string>();
    for (const [index, statement] of read.entries()) {
      const key = `${statement.kind} ${statement.qualified}`;
      if (keys.has(key))
        throw new Error(`A declaration names each object once: ${key}`);
      keys.add(key);
      if (
        statement.kind === 'comment' &&
        !read
          .slice(0, index)
          .some(
            (earlier) =>
              earlier.kind !== 'comment' && describes(statement, earlier),
          )
      )
        throw new Error(
          `A comment of a declaration describes an object that an earlier statement makes: ${statement.statement}`,
        );
      if (statement.kind === 'trigger') ordered(statement, read, index);
    }
    this.#statements = read;
    this.#ledger = `${quote(options.ledgerSchema ?? 'public')}.${quote(LEDGER)}`;
  }

  /** The drift of the declaration, and each declared object that is missing or stale, in the order of the declaration. */
  async drift(
    session: Pick<PostgresSession, 'query'>,
    options: SignalOption = {},
  ): Promise<DriftReport> {
    let rows: readonly Record<string, unknown>[];
    try {
      rows = await this.#read(session, 'owner', options, true);
    } catch (error) {
      // A ledger that a version before the owner wrote has no owner column,
      // so it shows no leftover; a database with no ledger has none either.
      if (hasCode(error, '42703'))
        rows = await this.#read(session, 'checksum', options);
      else if (undefinedTable(error))
        rows = await this.#read(session, 'none', options);
      else throw error;
    }
    return this.#report(
      this.#drifts(rows.filter(({ position }) => position !== null)),
      leftoversOf(rows),
    );
  }

  /** Throws SchemaDriftError when the drift is not 'fits'. A package calls it when it opens (ADR 0007). */
  async check(
    session: Pick<PostgresSession, 'query'>,
    options: SignalOption = {},
  ): Promise<void> {
    const { drift, objects } = await this.drift(session, options);
    if (drift !== 'fits') throw new SchemaDriftError(objects);
  }

  /** The host chooses rows when it applies. It has no default. */
  async apply(
    session: PostgresSession,
    options: { readonly rows: Rows } & SignalOption,
  ): Promise<void> {
    const { rows, ...queryOptions } = options;
    if (rows !== 'replace' && rows !== 'keep')
      throw new TypeError(
        `apply needs rows: 'replace' or 'keep'. It has no default. It got ${String(rows)}.`,
      );
    // The transaction of the session takes no signal: an aborted signal
    // stops apply before it begins one.
    options.signal?.throwIfAborted();
    await session.transaction(async (transaction) => {
      await transaction.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(${LOCK})`,
        [],
        queryOptions,
      );
      // The read inside the lock asks the catalog whether the ledger exists,
      // and whether it has the owner of each row, where drift tries the
      // ledger and catches 42P01. A session may end the transaction on any
      // failed query, even one that the work catches in a savepoint: the
      // fromPglite adapter of pg-boss rolls it back, and sql.begin of
      // postgres.js rethrows the error at its end (#7010).
      const [found] = await transaction.query(
        `SELECT r.oid IS NOT NULL AS ledger, EXISTS (SELECT FROM pg_catalog.pg_attribute AS a WHERE a.attrelid = r.oid AND a.attname = 'owner' AND NOT a.attisdropped) AS owner
FROM (SELECT pg_catalog.to_regclass($1) AS oid) AS r`,
        [this.#ledger],
        queryOptions,
      );
      const ledger = found?.ledger === true;
      // A ledger that a version before the owner wrote gets the column; its
      // rows have none until a declaration that names them claims them.
      if (ledger && found?.owner !== true)
        await transaction.query(
          `ALTER TABLE ${this.#ledger} ADD COLUMN owner text`,
          [],
          queryOptions,
        );
      const read = await this.#read(
        transaction,
        ledger ? 'owner' : 'none',
        queryOptions,
      );
      refuseOthers(
        this.#name,
        read.flatMap((row) => {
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
      const drifts = new Map(this.#drifts(read));
      const application = new Application(
        transaction,
        this.#statements,
        drifts,
        rows,
        queryOptions,
      );
      const named = [
        this.#statements.map(({ kind }) => kind),
        this.#statements.map(({ qualified }) => qualified),
      ];
      if (ledger)
        // Each object that the name owns and the declaration no longer names
        // goes, with its ledger row (ADR 0002).
        await application.remove(
          (
            await transaction.query(
              REMOVED(this.#ledger),
              [this.#name, ...named],
              queryOptions,
            )
          ).map((row): Removed => ({
            kind: String(row.kind),
            name: String(row.name),
            object:
              row.schema === null
                ? null
                : { schema: String(row.schema), name: String(row.object) },
            table:
              row.table === null
                ? null
                : { schema: String(row.schema), name: String(row.table) },
          })),
        );
      // The indexes on the declared tables and the triggers on the declared
      // tables and views that the declaration does not name go next, with
      // each rows option, as sqlpackage, Atlas and Prisma drop them (ADR
      // 0002), but not one that another declaration owns. A rebuild then has
      // none to carry.
      const undeclared = await this.#undeclared(
        transaction,
        ledger,
        queryOptions,
      );
      for (const { sql } of undeclared)
        await transaction.query(sql, [], queryOptions);
      // The ledger row of a dropped one, which an older version wrote.
      if (ledger && undeclared.length > 0)
        await transaction.query(
          `DELETE FROM ${this.#ledger} WHERE owner IS NULL AND (kind, name) IN (SELECT * FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[])))`,
          [
            undeclared.map(({ kind }) => kind),
            undeclared.map(({ qualified }) => qualified),
          ],
          queryOptions,
        );
      if (drifts.size === 0) {
        await application.removeLate();
        return;
      }
      const made = await application.run();
      await application.removeLate();
      if (!ledger)
        await transaction.query(
          `CREATE TABLE ${this.#ledger} (name text NOT NULL, kind text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT pg_catalog.now(), owner text, PRIMARY KEY (kind, name))`,
          [],
          queryOptions,
        );
      const written = this.#statements.filter((statement) =>
        made.has(statement),
      );
      const rowPlaceholders = written.map(
        (_, index) =>
          `($${index * 4 + 1}, $${index * 4 + 2}, $${index * 4 + 3}, $${index * 4 + 4})`,
      );
      await transaction.query(
        `INSERT INTO ${this.#ledger} (name, kind, checksum, owner) VALUES ${rowPlaceholders.join(', ')} ON CONFLICT (kind, name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = EXCLUDED.applied_at, owner = EXCLUDED.owner`,
        written.flatMap(({ qualified, kind, checksum }) => [
          qualified,
          kind,
          checksum,
          this.#name,
        ]),
        queryOptions,
      );
    });
  }

  // One query: the declared objects, whether the catalog lists each one, and
  // the checksum of its ledger row when the ledger is read.
  async #read(
    session: Pick<PostgresSession, 'query'>,
    ledger: 'none' | 'checksum' | 'owner',
    options: SignalOption,
    leftovers = false,
  ): Promise<readonly Record<string, unknown>[]> {
    if (this.#statements.length === 0) return [];
    const values = this.#statements.map((_, index) => {
      const placeholders = DECLARED_COLUMN_TYPES.map(
        (type, column) =>
          `$${index * DECLARED_COLUMN_TYPES.length + column + 1}::${type}`,
      );
      return `(${placeholders.join(', ')})`;
    });
    const parameters = this.#statements.flatMap((statement, index) => {
      if (statement.kind !== 'comment')
        return [
          index,
          statement.kind,
          statement.object.schema,
          statement.object.name,
          statement.qualified,
          RELKINDS[statement.kind],
          null,
          null,
          statement.kind === 'trigger' ? statement.table.name : null,
        ];
      const { on } = statement;
      return [
        index,
        statement.kind,
        on.object.schema,
        on.object.name,
        statement.qualified,
        on.kind === 'column' ? COLUMN_RELKINDS : RELKINDS[on.kind],
        on.kind,
        on.kind === 'column' ? on.column : null,
        null,
      ];
    });
    const columns =
      '(position, kind, schema, name, qualified, relkinds, target, attribute, "table")';
    const declared = `SELECT d.position, ${PRESENT} AS present, ${DISABLED} AS disabled, ${ledger === 'none' ? 'NULL::text' : 'l.checksum'} AS recorded, ${ledger === 'owner' ? 'l.owner' : 'NULL::text'} AS owner`;
    const join =
      ledger === 'none'
        ? ''
        : `LEFT JOIN ${this.#ledger} AS l ON l.kind = d.kind AND l.name = d.qualified`;
    if (!leftovers)
      return session.query(
        `${declared}
FROM (VALUES ${values.join(', ')}) AS d ${columns}
${join}
ORDER BY d.position`,
        parameters,
        options,
      );
    // The leftovers in the same query: each row that the name owns, that no
    // statement names, and whose object the catalog stores (#7155).
    return session.query(
      `WITH d ${columns} AS (VALUES ${values.join(', ')})
${declared}, NULL AS leftover_kind, NULL AS leftover_name
FROM d
${join}
UNION ALL
SELECT NULL, NULL, NULL, NULL, NULL, l.kind, l.name
FROM ${this.#ledger} AS l
JOIN LATERAL (
${CATALOG_OBJECT}
) AS x ON true
WHERE l.owner = $${parameters.length + 1} AND NOT EXISTS (SELECT FROM d WHERE d.kind = l.kind AND d.qualified = l.name)
ORDER BY 1, 6, 7`,
      [...parameters, this.#name],
      options,
    );
  }

  // The DROP of each index on a declared table and each trigger on a
  // declared table or view that the declaration does not name. The index of
  // a PRIMARY KEY, a UNIQUE or an EXCLUDE is its constraint's, which the
  // CREATE TABLE makes. An internal trigger is a foreign key's or a
  // deferrable constraint's. An index or a trigger that a partition has from
  // its parent goes with the parent's. One that another declaration owns in
  // the ledger stays. One query reads both.
  async #undeclared(
    session: Pick<PostgresSession, 'query'>,
    ledger: boolean,
    options: SignalOption,
  ): Promise<{ sql: string; kind: string; qualified: string }[]> {
    const relations = this.#statements.filter(
      (statement): statement is DeclaredObject =>
        statement.kind === 'table' || statement.kind === 'view',
    );
    if (relations.length === 0) return [];
    const declared = `WITH d (schema, name, relkinds) AS (SELECT * FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[]), pg_catalog.unnest($3::text[])))`;
    const parameters = [
      relations.map(({ object }) => object.schema),
      relations.map(({ object }) => object.name),
      relations.map(({ kind }) => RELKINDS[kind]),
      ...(ledger ? [this.#name] : []),
    ];
    const others = (kind: string, name: string) =>
      ledger
        ? `\n  AND NOT EXISTS (SELECT FROM ${this.#ledger} AS o WHERE o.owner <> $4 AND o.kind = '${kind}' AND o.name = ${name})`
        : '';
    const found = await session.query(
      `${declared}
SELECT 'index' AS kind, n.nspname AS schema, c.relname AS name, NULL::name AS trigger
FROM d
JOIN pg_catalog.pg_namespace AS n ON n.nspname = d.schema
JOIN pg_catalog.pg_class AS t ON t.relnamespace = n.oid AND t.relname = d.name AND t.relkind IN ('r', 'p')
JOIN pg_catalog.pg_index AS i ON i.indrelid = t.oid
JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_constraint AS k WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid)
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits AS h WHERE h.inhrelid = i.indexrelid)${others('index', "pg_catalog.concat_ws('.', n.nspname, c.relname)")}
UNION ALL
SELECT 'trigger', n.nspname, c.relname, g.tgname
FROM d
JOIN pg_catalog.pg_namespace AS n ON n.nspname = d.schema
JOIN pg_catalog.pg_class AS c ON c.relnamespace = n.oid AND c.relname = d.name AND pg_catalog.strpos(d.relkinds, c.relkind::text) > 0
JOIN pg_catalog.pg_trigger AS g ON g.tgrelid = c.oid
WHERE NOT g.tgisinternal AND g.tgparentid = 0${others('trigger', "pg_catalog.concat_ws('.', n.nspname, c.relname, g.tgname)")}
ORDER BY 1, 2, 3, 4`,
      parameters,
      options,
    );
    return found.flatMap((row) => {
      const object = catalogName(row);
      if (row.kind === 'index') {
        const qualified = `${object.schema}.${object.name}`;
        return this.#statements.some(
          (statement) =>
            statement.kind === 'index' && sameName(statement.object, object),
        )
          ? []
          : [
              {
                sql: `DROP INDEX ${qualify(object)}`,
                kind: 'index',
                qualified,
              },
            ];
      }
      const name = String(row.trigger);
      const qualified = `${object.schema}.${object.name}.${name}`;
      return this.#statements.some(
        (statement) =>
          statement.kind === 'trigger' &&
          sameName(statement.table, object) &&
          statement.object.name === name,
      )
        ? []
        : [
            {
              sql: `DROP TRIGGER ${quote(name)} ON ${qualify(object)}`,
              kind: 'trigger',
              qualified,
            },
          ];
    });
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
      if (row.present !== true) drifts.set(statement, 'missing');
      else if (
        statement.kind !== 'schema' &&
        (row.recorded !== statement.checksum || row.disabled === true)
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

type View = {
  readonly object: CatalogName;
  readonly depth: number;
  readonly definition: string;
  readonly options: string | null;
};

type ForeignKey = {
  readonly table: CatalogName;
  readonly name: string;
  readonly definition: string;
};

// What the catalog has on one table before apply drops it or renames it away.
type Capture = {
  readonly views: readonly View[];
  readonly foreignKeys: readonly ForeignKey[];
  readonly indexes: readonly CatalogName[];
  readonly sequences: readonly CatalogName[];
  readonly columns: readonly string[];
  readonly key: readonly string[];
};

// One apply, inside the transaction and the lock: it works on the stale and
// the missing objects, in the order of the declaration (ADR 0012), and gives
// each declared object that it made.
class Application {
  readonly #session: PostgresSession;
  readonly #statements: readonly DeclaredStatement[];
  readonly #drifts: Map<DeclaredStatement, ObjectDrift>;
  readonly #rows: Rows;
  readonly #queryOptions: SignalOption;
  readonly #made = new Set<DeclaredStatement>();
  // The declared triggers that apply dropped with their table, their view or
  // the function that they execute. The run loop makes each at its own place,
  // after what it needs (#7060).
  readonly #pending = new Set<DeclaredTrigger>();
  readonly #temporary = randomBytes(6).toHex();
  #renamed = 0;
  // The drops of removed tables and of the routines and sequences that go
  // after them, which wait until run has rebuilt the declared tables (#7156).
  #late: string[] = [];

  constructor(
    session: PostgresSession,
    statements: readonly DeclaredStatement[],
    drifts: Map<DeclaredStatement, ObjectDrift>,
    rows: Rows,
    queryOptions: SignalOption,
  ) {
    this.#session = session;
    this.#statements = statements;
    this.#drifts = drifts;
    this.#rows = rows;
    this.#queryOptions = queryOptions;
  }

  async run(): Promise<ReadonlySet<DeclaredStatement>> {
    for (const statement of this.#statements) {
      if (statement.kind === 'trigger' && this.#pending.has(statement)) {
        await this.#make(statement);
        continue;
      }
      if (this.#made.has(statement)) continue;
      const drift = this.#drifts.get(statement);
      if (drift === 'missing') await this.#make(statement);
      else if (drift === 'stale') await this.#replace(statement);
    }
    // A trigger that executes a function by a name with no schema may come
    // before it, and so before the place where apply dropped it.
    for (const trigger of this.#pending) await this.#make(trigger);
    return this.#made;
  }

  // Drops each object that the declaration owns and no longer names (ADR
  // 0002). With rows: 'keep', a table with rows makes apply refuse first. A
  // comment whose object stays is removed; a schema stays. A declared view
  // that reads a dropped object, and a declared trigger that executes one,
  // go first, and run makes each from its statement. Any other object that
  // depends on one makes the DROP fail with the error of the database.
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
        await this.#query(
          `LOCK TABLE ${qualify(table)} IN ACCESS EXCLUSIVE MODE`,
        );
        const [counted] = await this.#query(
          `SELECT count(*) AS rows FROM ${qualify(table)}`,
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
    for (const { kind, name } of removed)
      if (kind === 'comment') {
        const sql = this.#uncomment(name);
        if (sql !== undefined) await this.#query(sql);
      }
    const views = present('view').map(({ object }) => object);
    const functions = present('function').map(({ object }) => object);
    const gone = [...tables, ...views, ...functions];
    const dependents =
      gone.length === 0
        ? { views: [], triggers: [] }
        : await this.#catalog(async () => {
            const read: View[] = [];
            for (const relation of [...tables, ...views])
              read.push(...(await this.#dependents(relation, 'relation')));
            for (const routine of functions)
              read.push(...(await this.#dependents(routine, 'function')));
            const triggers: { table: CatalogName; name: string }[] = [];
            for (const routine of functions)
              triggers.push(...(await this.#executing(routine)));
            return { views: read, triggers };
          });
    for (const trigger of dependents.triggers) {
      const statement = this.#declaredTrigger(trigger.table, trigger.name);
      if (statement === undefined) continue;
      await this.#query(
        `DROP TRIGGER ${quote(trigger.name)} ON ${qualify(trigger.table)}`,
      );
      this.#pending.add(statement);
    }
    const declaredViews = merged(dependents.views).flatMap(({ object }) => {
      if (gone.some((removedView) => sameName(removedView, object))) return [];
      const statement = this.#statements.find(
        (candidate): candidate is DeclaredObject =>
          candidate.kind === 'view' && sameName(candidate.object, object),
      );
      return statement === undefined ? [] : [statement];
    });
    for (const view of declaredViews) this.#drifts.set(view, 'missing');
    this.#dropped(declaredViews.map(({ object }) => object));
    for (const { object, table } of present('trigger'))
      if (table !== null)
        await this.#query(
          `DROP TRIGGER ${quote(object.name)} ON ${qualify(table)}`,
        );
    const drop = async (what: string, objects: readonly CatalogName[]) => {
      if (objects.length > 0)
        await this.#query(`DROP ${what} ${objects.map(qualify).join(', ')}`);
    };
    await drop('VIEW', [
      ...declaredViews.map(({ object }) => object),
      ...views,
    ]);
    await drop(
      'INDEX',
      present('index').map(({ object }) => object),
    );
    // A removed table goes after run, so that a declared table that referred
    // to it is rebuilt without the reference first, as a schema compare drops
    // a foreign key before the table it references (#7156). One whose name a
    // declared object takes goes now, before its CREATE.
    const reused = (object: CatalogName) =>
      this.#statements.some(
        (statement) =>
          (statement.kind === 'table' ||
            statement.kind === 'view' ||
            statement.kind === 'sequence' ||
            statement.kind === 'index') &&
          sameName(statement.object, object),
      );
    await drop('TABLE', tables.filter(reused));
    const later = (what: string, objects: readonly CatalogName[]) =>
      objects.length === 0
        ? []
        : [`DROP ${what} ${objects.map(qualify).join(', ')}`];
    this.#late = [
      ...later(
        'TABLE',
        tables.filter((table) => !reused(table)),
      ),
      // A function that a dropped table's default or check calls goes after
      // the table.
      ...later('FUNCTION', functions),
      ...later(
        'PROCEDURE',
        present('procedure').map(({ object }) => object),
      ),
      // A sequence that a dropped table's column owns went with the table.
      ...later(
        'SEQUENCE IF EXISTS',
        present('sequence').map(({ object }) => object),
      ),
    ];
  }

  async removeLate(): Promise<void> {
    for (const sql of this.#late) await this.#query(sql);
    this.#late = [];
  }

  // The COMMENT that removes a comment that the declaration no longer names,
  // when its object stays: 'column app.runs.name' or 'table app.runs'.
  #uncomment(name: string): string | undefined {
    const space = name.indexOf(' ');
    const target = name.slice(0, space);
    const rest = name.slice(space + 1);
    for (const statement of this.#statements) {
      if (statement.kind === 'comment' || statement.kind === 'trigger')
        continue;
      if (this.#drifts.get(statement) === 'missing') continue;
      if (
        target === 'column' &&
        (statement.kind === 'table' || statement.kind === 'view') &&
        rest.startsWith(`${statement.qualified}.`)
      )
        return `COMMENT ON COLUMN ${qualify(statement.object)}.${quote(rest.slice(statement.qualified.length + 1))} IS NULL`;
      if (statement.kind === target && statement.qualified === rest)
        return `COMMENT ON ${target.toUpperCase()} ${target === 'schema' ? quote(statement.object.name) : qualify(statement.object)} IS NULL`;
    }
    return undefined;
  }

  async #replace(statement: DeclaredStatement): Promise<void> {
    if (statement.kind === 'comment') {
      // A COMMENT replaces the text that its target had (ADR 0017).
      await this.#make(statement);
      return;
    }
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
        await this.#query(`DROP INDEX ${name}`);
        break;
      case 'function':
        await this.#function(statement);
        return;
      case 'procedure':
        await this.#query(`DROP PROCEDURE ${name}`);
        break;
      case 'trigger':
        await this.#query(
          `DROP TRIGGER ${quote(statement.object.name)} ON ${qualify(statement.table)}`,
        );
        break;
      case 'schema':
        // A declared schema has only its name: it is missing or it fits.
        return;
    }
    await this.#make(statement);
  }

  // The stale table, and each declared table that refers to one of them, so
  // no kept row refers to a row that is gone (rows: 'replace').
  async #referring(table: DeclaredObject): Promise<DeclaredObject[]> {
    const group = [table];
    for (let index = 0; index < group.length; index += 1) {
      const referred = group[index];
      if (referred === undefined) break;
      const referrers = await this.#query(
        `SELECT n.nspname AS schema, c.relname AS name
FROM pg_catalog.pg_constraint AS k
JOIN pg_catalog.pg_class AS c ON c.oid = k.conrelid
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
WHERE k.contype = 'f' AND k.confrelid = $1::pg_catalog.regclass AND k.conrelid <> k.confrelid`,
        [qualify(referred.object)],
      );
      for (const referrer of referrers) {
        const declaredTable = this.#statements.find(
          (statement): statement is DeclaredObject =>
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
  async #tables(group: readonly DeclaredObject[]): Promise<void> {
    const captures = await this.#catalog(async () => {
      const read: Capture[] = [];
      for (const table of group) read.push(await this.#capture(table.object));
      return read;
    });
    const views = merged(captures.flatMap(({ views }) => views));
    const foreignKeys = captures
      .flatMap(({ foreignKeys }) => foreignKeys)
      .filter(
        ({ table }) => !group.some(({ object }) => sameName(table, object)),
      );
    if (views.length > 0)
      await this.#query(
        `DROP VIEW ${views.map(({ object }) => qualify(object)).join(', ')}`,
      );
    this.#dropped([
      ...views.map(({ object }) => object),
      ...group.map(({ object }) => object),
    ]);
    for (const { table, name } of foreignKeys)
      await this.#query(
        `ALTER TABLE ${qualify(table)} DROP CONSTRAINT ${quote(name)}`,
      );
    const kept = new Map<DeclaredObject, string>();
    if (this.#rows === 'keep')
      for (const [index, table] of group.entries()) {
        const capture = captures[index];
        if (capture === undefined) continue;
        // The old table, its indexes and its sequences go away first, so
        // each name that the statement makes is free (ADR 0012).
        const old = this.#away();
        await this.#query(
          `ALTER TABLE ${qualify(table.object)} RENAME TO ${quote(old)}`,
        );
        for (const index of capture.indexes)
          await this.#query(
            `ALTER INDEX ${qualify(index)} RENAME TO ${quote(this.#away())}`,
          );
        for (const sequence of capture.sequences)
          await this.#query(
            `ALTER SEQUENCE ${qualify(sequence)} RENAME TO ${quote(this.#away())}`,
          );
        kept.set(table, old);
      }
    else
      for (const table of group.toReversed())
        await this.#query(`DROP TABLE ${qualify(table.object)}`);
    for (const table of group) await this.#make(table);
    for (const [index, table] of group.entries()) {
      const old = kept.get(table);
      const capture = captures[index];
      if (old === undefined || capture === undefined) continue;
      await this.#copy(
        table.object,
        { schema: table.object.schema, name: old },
        capture,
      );
      await this.#query(
        `DROP TABLE ${qualify({ schema: table.object.schema, name: old })}`,
      );
    }
    for (const [index, table] of group.entries()) {
      for (const statement of this.#statements)
        if (
          statement.kind === 'index' &&
          sameName(statement.table, table.object)
        )
          await this.#make(statement);
    }
    for (const { table, name, definition } of foreignKeys)
      await this.#query(
        `ALTER TABLE ${qualify(table)} ADD CONSTRAINT ${quote(name)} ${definition}`,
      );
    await this.#views(views);
  }

  // Copies the columns that both tables have, by name, in the order of the
  // old table's primary key, with the stored values of identity columns, and
  // moves each sequence of a copied column past the largest copied value.
  async #copy(
    table: CatalogName,
    old: CatalogName,
    capture: Capture,
  ): Promise<void> {
    const columns = (
      await this.#query(
        `SELECT a.attname AS name, pg_catalog.pg_get_serial_sequence($1, a.attname) AS sequence
FROM pg_catalog.pg_attribute AS a
WHERE a.attrelid = $1::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
ORDER BY a.attnum`,
        [qualify(table)],
      )
    ).filter(({ name }) => capture.columns.includes(String(name)));
    if (columns.length === 0) return;
    const names = columns.map(({ name }) => quote(String(name))).join(', ');
    const order =
      capture.key.length === 0
        ? ''
        : ` ORDER BY ${capture.key.map(quote).join(', ')}`;
    await this.#query(
      `INSERT INTO ${qualify(table)} (${names}) OVERRIDING SYSTEM VALUE SELECT ${names} FROM ${qualify(old)}${order}`,
    );
    for (const { name, sequence } of columns)
      if (typeof sequence === 'string')
        await this.#query(
          `SELECT pg_catalog.setval($1, m.value) FROM (SELECT max(${quote(String(name))}) AS value FROM ${qualify(table)}) AS m WHERE m.value IS NOT NULL`,
          [sequence],
        );
  }

  // A stale view is dropped with the views that read it, made from its
  // statement, and the views that read it are made again.
  async #view(view: DeclaredObject): Promise<void> {
    const views = await this.#catalog(() =>
      this.#dependents(view.object, 'relation'),
    );
    const dropped = [...views.map(({ object }) => object), view.object];
    await this.#query(`DROP VIEW ${dropped.map(qualify).join(', ')}`);
    this.#dropped(dropped);
    await this.#make(view);
    await this.#views(views);
  }

  // A stale function is dropped with the views that read it and the
  // triggers that execute it, made from its statement, and the views and the
  // triggers are made again (ADR 0018): a declared trigger at its own place,
  // any other from its definition.
  async #function(routine: DeclaredObject): Promise<void> {
    const { views, triggers } = await this.#catalog(async () => ({
      views: await this.#dependents(routine.object, 'function'),
      triggers: await this.#executing(routine.object),
    }));
    for (const trigger of triggers) {
      await this.#query(
        `DROP TRIGGER ${quote(trigger.name)} ON ${qualify(trigger.table)}`,
      );
      const statement = this.#declaredTrigger(trigger.table, trigger.name);
      if (statement !== undefined) this.#pending.add(statement);
    }
    if (views.length > 0)
      await this.#query(
        `DROP VIEW ${views.map(({ object }) => qualify(object)).join(', ')}`,
      );
    this.#dropped(views.map(({ object }) => object));
    await this.#query(`DROP FUNCTION ${qualify(routine.object)}`);
    await this.#make(routine);
    await this.#views(views);
    for (const trigger of triggers)
      if (this.#declaredTrigger(trigger.table, trigger.name) === undefined)
        await this.#query(trigger.definition);
  }

  // The triggers that execute the function, with their tables and their
  // definitions. An internal trigger executes a function of the catalog.
  async #executing(
    routine: CatalogName,
  ): Promise<{ table: CatalogName; name: string; definition: string }[]> {
    const rows = await this.#query(
      `SELECT n.nspname AS schema, c.relname AS name, t.tgname AS trigger, pg_catalog.pg_get_triggerdef(t.oid) AS definition
FROM pg_catalog.pg_trigger AS t
JOIN pg_catalog.pg_class AS c ON c.oid = t.tgrelid
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
WHERE t.tgfoid = $1::pg_catalog.regproc AND NOT t.tgisinternal
ORDER BY n.nspname, c.relname, t.tgname`,
      [qualify(routine)],
    );
    return rows.map((row) => ({
      table: catalogName(row),
      name: String(row.trigger),
      definition: String(row.definition),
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

  #declaredTrigger(
    table: CatalogName,
    name: string,
  ): DeclaredTrigger | undefined {
    return this.#statements.find(
      (statement): statement is DeclaredTrigger =>
        statement.kind === 'trigger' &&
        sameName(statement.table, table) &&
        statement.object.name === name,
    );
  }

  // A stale sequence is made from its statement. With rows: 'keep', it keeps
  // its last value.
  async #sequence(sequence: DeclaredObject): Promise<void> {
    const name = qualify(sequence.object);
    const [last] =
      this.#rows === 'keep'
        ? await this.#query(`SELECT last_value, is_called FROM ${name}`)
        : [];
    await this.#query(`DROP SEQUENCE ${name}`);
    await this.#make(sequence);
    if (last !== undefined)
      await this.#query(`SELECT pg_catalog.setval($1, $2, $3)`, [
        name,
        last.last_value,
        last.is_called,
      ]);
  }

  // Makes each view again, the views that others read first: a declared
  // view from its statement, any other view from its definition.
  async #views(views: readonly View[]): Promise<void> {
    for (const view of views) {
      const statement = this.#statements.find(
        (candidate) =>
          candidate.kind === 'view' && sameName(view.object, candidate.object),
      );
      if (statement !== undefined) await this.#make(statement);
      else
        await this.#query(
          `CREATE VIEW ${qualify(view.object)}${view.options ? ` WITH (${view.options})` : ''} AS ${view.definition}`,
        );
    }
  }

  async #capture(table: CatalogName): Promise<Capture> {
    const name = qualify(table);
    const foreignKeys = await this.#query(
      `SELECT n.nspname AS schema, c.relname AS name, k.conname AS constraint, pg_catalog.pg_get_constraintdef(k.oid) AS definition
FROM pg_catalog.pg_constraint AS k
JOIN pg_catalog.pg_class AS c ON c.oid = k.conrelid
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
WHERE k.contype = 'f' AND k.confrelid = $1::pg_catalog.regclass AND k.conrelid <> k.confrelid
ORDER BY n.nspname, c.relname, k.conname`,
      [name],
    );
    const indexes = await this.#query(
      `SELECT n.nspname AS schema, c.relname AS name
FROM pg_catalog.pg_index AS i
JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
WHERE i.indrelid = $1::pg_catalog.regclass
ORDER BY c.relname`,
      [name],
    );
    const sequences = await this.#query(
      `SELECT n.nspname AS schema, c.relname AS name
FROM pg_catalog.pg_depend AS d
JOIN pg_catalog.pg_class AS c ON c.oid = d.objid
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
  AND d.refobjid = $1::pg_catalog.regclass AND c.relkind = 'S' AND d.deptype IN ('a', 'i')`,
      [name],
    );
    const columns = await this.#query(
      `SELECT a.attname AS name FROM pg_catalog.pg_attribute AS a
WHERE a.attrelid = $1::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped`,
      [name],
    );
    const key = await this.#query(
      `SELECT a.attname AS name
FROM pg_catalog.pg_index AS i
CROSS JOIN LATERAL pg_catalog.unnest(i.indkey) WITH ORDINALITY AS k (attnum, position)
JOIN pg_catalog.pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
WHERE i.indrelid = $1::pg_catalog.regclass AND i.indisprimary
ORDER BY k.position`,
      [name],
    );
    return {
      views: await this.#dependents(table, 'relation'),
      foreignKeys: foreignKeys.map((row) => ({
        table: catalogName(row),
        name: String(row.constraint),
        definition: String(row.definition),
      })),
      indexes: indexes.map(catalogName),
      sequences: sequences.map(catalogName),
      columns: columns.map(({ name }) => String(name)),
      key: key.map(({ name }) => String(name)),
    };
  }

  // The views that read the relation or call the function, and the views
  // that read those, the views that others read first.
  async #dependents(
    object: CatalogName,
    of: 'relation' | 'function',
  ): Promise<View[]> {
    const first =
      of === 'relation'
        ? `d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid = $1::pg_catalog.regclass AND r.ev_class <> d.refobjid`
        : `d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.refobjid = $1::pg_catalog.regproc`;
    const rows = await this.#query(
      `WITH RECURSIVE dependents (oid, depth) AS (
  SELECT r.ev_class, 1
  FROM pg_catalog.pg_depend AS d
  JOIN pg_catalog.pg_rewrite AS r ON r.oid = d.objid
  WHERE d.classid = 'pg_catalog.pg_rewrite'::pg_catalog.regclass AND ${first}
  UNION ALL
  SELECT r.ev_class, dependents.depth + 1
  FROM dependents
  JOIN pg_catalog.pg_depend AS d ON d.refobjid = dependents.oid
  JOIN pg_catalog.pg_rewrite AS r ON r.oid = d.objid
  WHERE d.classid = 'pg_catalog.pg_rewrite'::pg_catalog.regclass AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND r.ev_class <> dependents.oid
)
SELECT n.nspname AS schema, c.relname AS name, max(dependents.depth) AS depth,
  pg_catalog.pg_get_viewdef(c.oid) AS definition, pg_catalog.array_to_string(c.reloptions, ', ') AS options
FROM dependents
JOIN pg_catalog.pg_class AS c ON c.oid = dependents.oid
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
WHERE c.relkind = 'v'
GROUP BY c.oid, n.nspname, c.relname
ORDER BY max(dependents.depth), n.nspname, c.relname`,
      [qualify(object)],
    );
    return rows.map((row) => ({
      object: catalogName(row),
      depth: Number(row.depth),
      definition: String(row.definition),
      options:
        typeof row.options === 'string' && row.options !== ''
          ? row.options
          : null,
    }));
  }

  // Reads definitions with only pg_catalog on the search path, so each name
  // in them carries its schema; the statements of the declaration then run
  // on the host's search path again.
  async #catalog<T>(read: () => Promise<T>): Promise<T> {
    const [path] = await this.#query(
      `SELECT pg_catalog.current_setting('search_path') AS path`,
    );
    await this.#query(
      `SELECT pg_catalog.set_config('search_path', 'pg_catalog', true)`,
    );
    const result = await read();
    await this.#query(`SELECT pg_catalog.set_config('search_path', $1, true)`, [
      String(path?.path),
    ]);
    return result;
  }

  #away(): string {
    this.#renamed += 1;
    return `zukhruf_schema_drift_${this.#temporary}_${this.#renamed}`;
  }

  // Makes the object, then runs each COMMENT of the declaration that
  // describes it, since a made object has no comments (ADR 0017).
  async #make(statement: DeclaredStatement): Promise<void> {
    await this.#query(statement.statement);
    this.#made.add(statement);
    if (statement.kind === 'trigger') this.#pending.delete(statement);
    if (statement.kind === 'comment') return;
    for (const comment of this.#statements)
      if (comment.kind === 'comment' && describes(comment, statement)) {
        await this.#query(comment.statement);
        this.#made.add(comment);
      }
  }

  #query(
    sql: string,
    parameters: readonly unknown[] = [],
  ): Promise<readonly Record<string, unknown>[]> {
    return this.#session.query(sql, parameters, this.#queryOptions);
  }
}

// A trigger comes after the table or the view that it is on, and after the
// declared function that it executes, so apply makes them first.
function ordered(
  trigger: DeclaredTrigger,
  read: readonly DeclaredStatement[],
  index: number,
): void {
  const earlier = read.slice(0, index);
  if (
    !earlier.some(
      (statement) =>
        (statement.kind === 'table' || statement.kind === 'view') &&
        sameName(statement.object, trigger.table),
    )
  )
    throw new Error(
      `A trigger of a declaration is on a table or a view that an earlier statement makes: ${trigger.statement}`,
    );
  const routine = trigger.function;
  const executes = (statement: DeclaredStatement) =>
    statement.kind === 'function' && sameName(routine, statement.object);
  if (routine !== undefined && read.some(executes) && !earlier.some(executes))
    throw new Error(
      `A trigger of a declaration executes a declared function that an earlier statement makes: ${trigger.statement}`,
    );
}

// Whether the comment describes the object, or a column of it.
function describes(
  comment: DeclaredComment,
  object: DeclaredObject | DeclaredTrigger,
): boolean {
  const { on } = comment;
  return on.kind === 'column'
    ? (object.kind === 'table' || object.kind === 'view') &&
        sameName(object.object, on.object)
    : object.kind === on.kind && sameName(object.object, on.object);
}

function catalogName(row: Record<string, unknown>): CatalogName {
  return { schema: String(row.schema), name: String(row.name) };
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
