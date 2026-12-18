import { posix } from 'node:path';

import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  joinPathFragments,
  logger,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

import { updateJsonIfChanged } from '../workspace.ts';

const name = 'move-checkpoint-stores-to-database';

const SOURCE = /\.[cm]?tsx?$/;

const checkpoint = '@zukhruf/checkpoint';
const sqliteOpen = '@zukhruf/sqlite-open';

type Engine = 'sqlite' | 'postgres' | 'sqlserver';

type Database = 'SqliteDatabase' | 'PostgresDatabase' | 'SqlServerDatabase';

/**
 * The database class of each engine, what a write got before it, and the
 * member of the database that holds that now.
 */
const engines: Readonly<
  Record<
    Engine,
    {
      readonly database: Database;
      readonly argument: string;
      readonly member: 'connection' | 'queryable';
    }
  >
> = {
  sqlite: {
    database: 'SqliteDatabase',
    argument: 'DatabaseSync',
    member: 'connection',
  },
  postgres: {
    database: 'PostgresDatabase',
    argument: 'PostgresQueryable',
    member: 'queryable',
  },
  sqlserver: {
    database: 'SqlServerDatabase',
    argument: 'SqlServerQueryable',
    member: 'queryable',
  },
};

/** The schema that `open` of 0.8.70 took when it was given none. */
const defaultSchemas = { postgres: 'public', sqlserver: 'dbo' } as const;

type Store =
  | 'SqliteCheckpointStore'
  | 'PostgresCheckpointStore'
  | 'SqlServerCheckpointStore'
  | 'MemoryCheckpointStore';

type WriteType = 'SqliteWrite' | 'PostgresWrite' | 'SqlServerWrite';

/** An export that @zukhruf/checkpoint no longer has. */
type Gone = Store | WriteType;

/** A class whose type argument was a write type and is an engine name now. */
type Generic = 'CheckpointStore' | 'ConsumerGroup' | 'PartitionContext';

type Export = Gone | Generic;

const engineOf: Readonly<Record<Gone, Engine>> = {
  SqliteCheckpointStore: 'sqlite',
  MemoryCheckpointStore: 'sqlite',
  SqliteWrite: 'sqlite',
  PostgresCheckpointStore: 'postgres',
  PostgresWrite: 'postgres',
  SqlServerCheckpointStore: 'sqlserver',
  SqlServerWrite: 'sqlserver',
};

/** The modules of @zukhruf/checkpoint 0.8.70 and what this rewrites of each. */
const exportsOf = new Map<string, ReadonlySet<Export>>([
  [
    checkpoint,
    new Set<Export>([
      'MemoryCheckpointStore',
      'CheckpointStore',
      'ConsumerGroup',
      'PartitionContext',
    ]),
  ],
  [
    `${checkpoint}/sqlite`,
    new Set<Export>(['SqliteCheckpointStore', 'SqliteWrite']),
  ],
  [
    `${checkpoint}/postgres`,
    new Set<Export>(['PostgresCheckpointStore', 'PostgresWrite']),
  ],
  [
    `${checkpoint}/sqlserver`,
    new Set<Export>(['SqlServerCheckpointStore', 'SqlServerWrite']),
  ],
]);

/** The subpaths that @zukhruf/checkpoint no longer has. */
const goneModules = new Set([
  `${checkpoint}/sqlite`,
  `${checkpoint}/postgres`,
  `${checkpoint}/sqlserver`,
]);

const sections = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
] as const;

type Manifest = Partial<
  Record<(typeof sections)[number], Record<string, string>>
>;

/** A name the new code needs, by the module that exports it. */
type Needed = 'CheckpointStore' | 'Write' | Database | 'open';

/** Whether the new code reads a name as a value or only as a type. */
type Use = 'value' | 'type';

const moduleOf: Readonly<Record<Needed, string>> = {
  CheckpointStore: checkpoint,
  Write: checkpoint,
  SqliteDatabase: '@zukhruf/database/sqlite',
  PostgresDatabase: '@zukhruf/database/postgres',
  SqlServerDatabase: '@zukhruf/database/sqlserver',
  open: sqliteOpen,
};

/** The packages that the new code imports, which a package.json may lack. */
const addedPackages = ['@zukhruf/database', sqliteOpen] as const;

function isNeeded(text: string): text is Needed {
  return Object.hasOwn(moduleOf, text);
}

/**
 * The name the new code of a file gives each name it needs, so that its
 * import cannot clash with a binding of the file (#9212): the name the file
 * imports it under from its module already; else the name itself, when no
 * identifier of the file reads so; else an alias, the name after the scope
 * of its module (ZukhrufSqliteDatabase, zukhrufOpen), with 2, 3, … after it
 * until no identifier of the file reads so.
 */
class LocalNames {
  /** Each name that the file binds otherwise, to the alias it imports it under. */
  readonly aliases = new Map<Needed, string>();
  readonly #locals = new Map<Needed, string>();
  readonly #taken = new Set<string>();
  readonly #imported = new Map<Needed, string>();

  constructor(source: ts.SourceFile) {
    const collect = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) this.#taken.add(node.text);
      ts.forEachChild(node, collect);
    };
    collect(source);
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const named = statement.importClause?.namedBindings;
      if (named === undefined || !ts.isNamedImports(named)) continue;
      const module = moduleName(statement);
      for (const element of named.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (
          isNeeded(imported) &&
          moduleOf[imported] === module &&
          !this.#imported.has(imported)
        )
          this.#imported.set(imported, element.name.text);
      }
    }
  }

  local(needed: Needed): string {
    const known = this.#locals.get(needed);
    if (known !== undefined) return known;
    const imported = this.#imported.get(needed);
    let local = imported ?? needed;
    if (imported === undefined && this.#taken.has(needed)) {
      const alias = /^[a-z]/.test(needed)
        ? `zukhruf${needed[0]?.toUpperCase()}${needed.slice(1)}`
        : `Zukhruf${needed}`;
      local = alias;
      for (let suffix = 2; this.#taken.has(local); suffix += 1)
        local = `${alias}${suffix}`;
      this.aliases.set(needed, local);
    }
    this.#taken.add(local);
    this.#locals.set(needed, local);
    return local;
  }
}

/**
 * @zukhruf/checkpoint keeps checkpoints in one CheckpointStore over a
 * Database of @zukhruf/database, which the store provisions at its first
 * operation, and types a store, a consumer group and a partition by the name
 * of its engine (checkpoint ADRs 0018 to 0022). In each TypeScript file of the
 * repo: a statement that applies or checks the declaration of a store goes,
 * and a spread of its statements in a host's declaration goes and is logged;
 * new SqliteCheckpointStore, an awaited PostgresCheckpointStore.open or
 * SqlServerCheckpointStore.open, and new MemoryCheckpointStore() become a
 * CheckpointStore over a SqliteDatabase, a PostgresDatabase or a
 * SqlServerDatabase, the one of MemoryCheckpointStore over open(':memory:')
 * of @zukhruf/sqlite-open, which zukhruf/no-raw-database-sync of
 * @zukhruf/eslint asks for; a write type as the engine of ConsumerGroup,
 * PartitionContext or CheckpointStore becomes the engine's name, and in any
 * other type Write of that engine; a store's class as a type becomes
 * CheckpointStore of its engine; the imports follow, each under the name
 * LocalNames gives it (an alias, logged, when the file binds that name
 * otherwise), and the nearest
 * package.json that declares @zukhruf/checkpoint gets @zukhruf/database, and
 * @zukhruf/sqlite-open when the file opens one, at that range. A use this cannot rewrite for sure stays and is logged with its
 * file, its line and the step to take by hand. Each change is logged.
 */
export default async function moveCheckpointToDatabase(
  tree: Tree,
): Promise<void> {
  const importers = new Map<string, ReadonlySet<string>>();
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!SOURCE.test(path)) return;
    if (
      path.split('/').some((part) => part === 'node_modules' || part === 'dist')
    )
      return;
    const before = tree.read(path, 'utf8');
    if (before === null) return;
    if (!before.includes(checkpoint)) return;
    const after = moveFile(path, before);
    if (after.text === before) return;
    tree.write(path, after.text);
    const packages = new Set(
      addedPackages.filter((added) =>
        after.needed
          .keys()
          .some(
            (needed) =>
              moduleOf[needed] === added ||
              moduleOf[needed].startsWith(`${added}/`),
          ),
      ),
    );
    if (packages.size > 0) importers.set(path, packages);
  });
  addDependencies(tree, importers);
  await formatFiles(tree);
}

/** The file after the rewrites, and the names its new code imports. */
function moveFile(
  path: string,
  before: string,
): { text: string; needed: ReadonlyMap<Needed, Use> } {
  const source = ts.createSourceFile(
    path,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const rewrite = new Rewrite(path, source);
  rewrite.visit(source);
  rewrite.finish();
  if (rewrite.changes.length === 0) return { text: before, needed: new Map() };
  const moved = applyChangesToString(before, rewrite.changes);
  const next = ts.createSourceFile(path, moved, ts.ScriptTarget.Latest, true);
  for (const needed of rewrite.needed.keys()) {
    const alias = rewrite.names.aliases.get(needed);
    if (alias !== undefined)
      logger.info(
        `${name}: ${path} imports ${needed} of '${moduleOf[needed]}' as ${alias}, since the file names ${needed} already`,
      );
  }
  return {
    text: applyChangesToString(
      moved,
      importChanges(next, rewrite.needed, rewrite.names),
    ),
    needed: rewrite.needed,
  };
}

/** The rewrites of one file, from its first parse. */
class Rewrite {
  readonly changes: StringChange[] = [];
  readonly needed = new Map<Needed, Use>();
  readonly names: LocalNames;
  readonly #path: string;
  readonly #source: ts.SourceFile;
  readonly #bindings: ReadonlyMap<string, Export>;
  /** The one engine whose store or write the file imports, if only one. */
  readonly #engine: Engine | undefined;
  readonly #importsGone: boolean;
  /** The nodes a rewrite or a warning already took, which the walk skips. */
  readonly #handled = new Set<ts.Node>();
  /** Each connection this wraps in a new SqliteDatabase, to its sites. */
  readonly #wrapped = new Map<string, ts.Node[]>();

  constructor(path: string, source: ts.SourceFile) {
    this.#path = path;
    this.#source = source;
    this.#bindings = bindings(source);
    this.names = new LocalNames(source);
    const used = new Set(
      this.#bindings
        .values()
        .filter(isGone)
        .map((gone) => engineOf[gone]),
    );
    this.#importsGone = used.size > 0;
    this.#engine = used.size === 1 ? used.values().next().value : undefined;
  }

  visit = (node: ts.Node): void => {
    if (this.#handled.has(node)) return;
    if (ts.isImportDeclaration(node)) {
      this.#namespaceImport(node);
      return;
    }
    if (
      (ts.isExportDeclaration(node) && isGoneModule(node.moduleSpecifier)) ||
      (ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        isGoneModule(node.arguments[0]))
    ) {
      this.#warn(
        node,
        `names '${goneModule(node)}', a subpath that @zukhruf/checkpoint no longer has, so it stays; import CheckpointStore from '${checkpoint}' and build it over a Database of @zukhruf/database by hand.`,
      );
      return;
    }
    if (ts.isExpressionStatement(node) && this.#dropApply(node)) return;
    if (ts.isSpreadElement(node) && this.#dropSpread(node)) return;
    if (
      (ts.isPropertyAccessExpression(node) || ts.isCallExpression(node)) &&
      this.#declarationUse(node)
    )
      return;
    if (ts.isNewExpression(node) && this.#newStore(node)) return;
    if (ts.isAwaitExpression(node) && this.#awaitedOpen(node)) return;
    if (ts.isCallExpression(node)) this.#call(node);
    if (ts.isHeritageClause(node)) this.#implementsStore(node);
    if (ts.isTypeReferenceNode(node) && this.#typeReference(node)) return;
    this.#generic(node);
    if (ts.isIdentifier(node)) this.#goneUse(node);
    ts.forEachChild(node, this.visit);
  };

  /** Logs each connection that this file now wraps in two SqliteDatabases. */
  finish(): void {
    if (this.#wrapped.size === 0) return;
    const existing = new Map<string, number>();
    const wrapper = this.names.local('SqliteDatabase');
    const count = (node: ts.Node): void => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === wrapper &&
        node.arguments?.length === 1
      ) {
        const [argument] = node.arguments;
        const key =
          argument === undefined
            ? undefined
            : connectionKey(argument, this.#source);
        if (key !== undefined) existing.set(key, (existing.get(key) ?? 0) + 1);
      }
      ts.forEachChild(node, count);
    };
    count(this.#source);
    for (const [key, sites] of this.#wrapped) {
      const total = sites.length + (existing.get(key) ?? 0);
      if (total < 2) continue;
      for (const site of sites)
        this.#warn(
          site,
          `wraps ${key} in a SqliteDatabase, which this file does ${total} times; one connection takes one SqliteDatabase, so build it once and pass that one to each use by hand.`,
        );
    }
  }

  /** `<declaration>.apply(…);` or `.check(…);` alone in a block: the statement goes. */
  #dropApply(statement: ts.ExpressionStatement): boolean {
    const expression = ts.isAwaitExpression(statement.expression)
      ? statement.expression.expression
      : statement.expression;
    if (
      !ts.isCallExpression(expression) ||
      !ts.isPropertyAccessExpression(expression.expression)
    )
      return false;
    const method = expression.expression.name.text;
    if (method !== 'apply' && method !== 'check') return false;
    const declaration = this.#declaration(expression.expression.expression);
    if (declaration === undefined) return false;
    const parent = statement.parent;
    if (
      !ts.isBlock(parent) &&
      !ts.isSourceFile(parent) &&
      !ts.isModuleBlock(parent) &&
      !ts.isCaseOrDefaultClause(parent)
    )
      return false;
    this.changes.push(deleteLines(this.#source, statement));
    this.#info(
      statement,
      `drops ${declaration}.${method}(…): CheckpointStore provisions its own tables at its first operation`,
    );
    return true;
  }

  /** `...<declaration>.statements` in an array: the element goes. */
  #dropSpread(spread: ts.SpreadElement): boolean {
    const array = spread.parent;
    const expression = spread.expression;
    if (
      !ts.isArrayLiteralExpression(array) ||
      !ts.isPropertyAccessExpression(expression) ||
      expression.name.text !== 'statements'
    )
      return false;
    const declaration = this.#declaration(expression.expression);
    if (declaration === undefined) return false;
    const elements = array.elements;
    const index = elements.indexOf(spread);
    const next = elements.at(index + 1);
    const previous = index > 0 ? elements.at(index - 1) : undefined;
    let start: number;
    let end: number;
    if (next !== undefined) {
      start = spread.getStart(this.#source);
      end = next.getStart(this.#source);
    } else if (previous !== undefined) {
      start = previous.getEnd();
      end = spread.getEnd();
    } else {
      start = elements.pos;
      end = array.getEnd() - 1;
    }
    this.changes.push({ type: ChangeType.Delete, start, length: end - start });
    this.#info(
      spread,
      `drops ...${declaration}.statements: CheckpointStore provisions its own tables at its first operation`,
    );
    this.#warn(
      spread,
      `the declaration that held ...${declaration}.statements no longer declares the checkpoint tables, and an apply with rows 'keep' refuses to drop them while they hold rows; apply it once with rows: 'replace' by hand, which drops the two tables and their checkpoints, so the store makes its own at its first operation and each partition starts with no checkpoint.`,
    );
    return true;
  }

  /** Any other use of a declaration stays and is logged. */
  #declarationUse(
    node: ts.PropertyAccessExpression | ts.CallExpression,
  ): boolean {
    const declaration = this.#declaration(node);
    if (declaration === undefined) return false;
    this.#warn(
      node,
      `uses ${declaration}, which is gone since CheckpointStore provisions its own tables at its first operation, so it stays; delete this use by hand.`,
    );
    if (ts.isCallExpression(node))
      for (const argument of node.arguments) this.visit(argument);
    return true;
  }

  /**
   * `SqliteCheckpointStore.declaration`, `PostgresCheckpointStore.declaration(…)`
   * or `SqlServerCheckpointStore.declaration(…)`, as the text a log names.
   */
  #declaration(node: ts.Expression): string | undefined {
    if (ts.isCallExpression(node)) {
      if (
        !ts.isPropertyAccessExpression(node.expression) ||
        node.expression.name.text !== 'declaration'
      )
        return undefined;
      const owner = this.#resolve(node.expression.expression);
      return owner === 'PostgresCheckpointStore' ||
        owner === 'SqlServerCheckpointStore'
        ? `${owner}.declaration(…)`
        : undefined;
    }
    if (
      !ts.isPropertyAccessExpression(node) ||
      node.name.text !== 'declaration' ||
      this.#resolve(node.expression) !== 'SqliteCheckpointStore'
    )
      return undefined;
    return 'SqliteCheckpointStore.declaration';
  }

  #newStore(node: ts.NewExpression): boolean {
    const constructed = this.#resolve(node.expression);
    const args = node.arguments ?? [];
    if (constructed === 'SqliteCheckpointStore') {
      const options = args.length === 1 ? members(args[0]) : undefined;
      const database = initializer(options?.get('database'));
      if (
        options === undefined ||
        options.size !== 1 ||
        database === undefined
      ) {
        this.#byHand(
          node,
          'new SqliteCheckpointStore(…) takes options other than { database }',
          `build new CheckpointStore(new SqliteDatabase(<its DatabaseSync>)) of '${checkpoint}' and '${moduleOf.SqliteDatabase}'`,
        );
        return false;
      }
      this.#replace(
        node,
        `new ${this.names.local('CheckpointStore')}(new ${this.names.local('SqliteDatabase')}(${this.#text(database)}))`,
        ['CheckpointStore', 'SqliteDatabase'],
      );
      const key = connectionKey(database, this.#source);
      if (key !== undefined)
        this.#wrapped.set(key, [...(this.#wrapped.get(key) ?? []), node]);
      this.#info(
        node,
        'new SqliteCheckpointStore({ database }) becomes new CheckpointStore(new SqliteDatabase(database))',
      );
      return true;
    }
    if (constructed === 'MemoryCheckpointStore') {
      if (args.length > 0) {
        this.#byHand(
          node,
          'new MemoryCheckpointStore(…) takes arguments',
          `build new CheckpointStore(new SqliteDatabase(open(':memory:'))) of '${checkpoint}', '${moduleOf.SqliteDatabase}' and '${sqliteOpen}'`,
        );
        return false;
      }
      this.#replace(
        node,
        `new ${this.names.local('CheckpointStore')}(new ${this.names.local('SqliteDatabase')}(${this.names.local('open')}(':memory:')))`,
        ['CheckpointStore', 'SqliteDatabase', 'open'],
      );
      this.#info(
        node,
        "new MemoryCheckpointStore() becomes new CheckpointStore(new SqliteDatabase(open(':memory:')))",
      );
      return true;
    }
    return false;
  }

  /** `await PostgresCheckpointStore.open({ queryable, schema })`, or SQL Server's. */
  #awaitedOpen(node: ts.AwaitExpression): boolean {
    const call = node.expression;
    if (!ts.isCallExpression(call)) return false;
    const store = this.#openedStore(call);
    if (store === undefined) return false;
    if (!this.#moveOpen(node, call, store))
      for (const argument of call.arguments) this.visit(argument);
    return true;
  }

  #moveOpen(
    node: ts.AwaitExpression,
    call: ts.CallExpression,
    store: 'PostgresCheckpointStore' | 'SqlServerCheckpointStore',
  ): boolean {
    const engine = engineOf[store] === 'postgres' ? 'postgres' : 'sqlserver';
    const { database } = engines[engine];
    const fallback = defaultSchemas[engine];
    const step = `build new CheckpointStore(new ${database}(<its queryable>, { schema: <its schema, '${fallback}' if it named none> })) of '${checkpoint}' and '${moduleOf[database]}'`;
    const options =
      call.arguments.length === 1 ? members(call.arguments[0]) : undefined;
    if (options?.has('signal')) {
      this.#byHand(
        call,
        `${store}.open(…) passes a signal, which a CheckpointStore takes on the first operation of its consumer group, since its constructor runs no query`,
        `${step}, and pass the signal to that operation`,
      );
      return false;
    }
    const queryable = initializer(options?.get('queryable'));
    const schema = options?.get('schema');
    if (
      options === undefined ||
      queryable === undefined ||
      options.size !== (schema === undefined ? 1 : 2)
    ) {
      this.#byHand(
        call,
        `${store}.open(…) takes options other than { queryable, schema }`,
        step,
      );
      return false;
    }
    let schemaText: string;
    if (schema === undefined) {
      schemaText = `schema: '${fallback}'`;
    } else if (ts.isShorthandPropertyAssignment(schema)) {
      schemaText = 'schema';
    } else {
      schemaText = `schema: ${this.#text(schema.initializer)}`;
    }
    this.#replace(
      node,
      `new ${this.names.local('CheckpointStore')}(new ${this.names.local(database)}(${this.#text(queryable)}, { ${schemaText} }))`,
      ['CheckpointStore', database],
    );
    this.#info(
      node,
      `await ${store}.open({ ${schema === undefined ? 'queryable' : 'queryable, schema'} }) becomes new CheckpointStore(new ${database}(queryable, { ${schema === undefined ? `schema: '${fallback}'` : 'schema'} }))`,
    );
    return true;
  }

  #openedStore(
    call: ts.CallExpression,
  ): 'PostgresCheckpointStore' | 'SqlServerCheckpointStore' | undefined {
    if (
      !ts.isPropertyAccessExpression(call.expression) ||
      call.expression.name.text !== 'open'
    )
      return undefined;
    const owner = this.#resolve(call.expression.expression);
    return owner === 'PostgresCheckpointStore' ||
      owner === 'SqlServerCheckpointStore'
      ? owner
      : undefined;
  }

  #call(node: ts.CallExpression): void {
    const store = this.#openedStore(node);
    if (store !== undefined) {
      const { database } = engines[engineOf[store]];
      this.#byHand(
        node,
        `${store}.open(…) is not awaited where it is called`,
        `put new CheckpointStore(new ${database}(<its queryable>, { schema: <its schema> })) of '${checkpoint}' and '${moduleOf[database]}' where its promise is awaited`,
      );
      return;
    }
    if (
      !this.#importsGone ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== 'commit'
    )
      return;
    for (const argument of node.arguments) {
      if (!ts.isObjectLiteralExpression(argument)) continue;
      const write = argument.properties.find(
        (property) =>
          property.name !== undefined &&
          ts.isIdentifier(property.name) &&
          property.name.text === 'write',
      );
      if (write !== undefined) this.#write(write);
    }
  }

  /** The `write` of a commit: its argument is a database now. */
  #write(write: ts.ObjectLiteralElementLike): void {
    if (this.#engine === undefined) {
      this.#warn(
        write,
        'passes a write, which gets the database of its store now (a SqliteDatabase, PostgresDatabase or SqlServerDatabase), so it stays; in its body, read the DatabaseSync from .connection or the queryable from .queryable by hand.',
      );
      return;
    }
    const { database, argument, member } = engines[this.#engine];
    this.#warn(
      write,
      `passes a write, which gets a ${database} now, no longer a ${argument}, so it stays; in its body, read the ${argument} from .${member} by hand.`,
    );
  }

  /** `implements CheckpointStore`: the port is a class now, with no members. */
  #implementsStore(clause: ts.HeritageClause): void {
    if (clause.token !== ts.SyntaxKind.ImplementsKeyword) return;
    for (const type of clause.types) {
      if (this.#resolve(type.expression) !== 'CheckpointStore') continue;
      this.#handled.add(type);
      const owner = clause.parent;
      const named = owner.name === undefined ? 'a class' : owner.name.text;
      this.#warn(
        type,
        `${named} implements CheckpointStore, which is a class now and no port, so it stays; keep the checkpoints in a CheckpointStore over a Database of @zukhruf/database, and read the effect of a commit in the database (SELECT total_changes(), the rows of zukhruf_checkpoint_states, a trigger RAISE(ABORT, …) for a refusal) by hand.`,
      );
    }
  }

  /** A store's class or a write type named as a type. */
  #typeReference(node: ts.TypeReferenceNode): boolean {
    const exported = this.#resolve(node.typeName);
    if (exported === undefined || node.typeArguments !== undefined)
      return false;
    if (isStore(exported)) {
      const engine = engineOf[exported];
      this.#replace(
        node,
        `${this.names.local('CheckpointStore')}<'${engine}'>`,
        [],
        ['CheckpointStore'],
      );
      this.#info(
        node,
        `the type ${exported} becomes CheckpointStore<'${engine}'>`,
      );
      return true;
    }
    if (isWrite(exported)) {
      const engine = engineOf[exported];
      const { database, argument, member } = engines[engine];
      this.#replace(
        node,
        `${this.names.local('Write')}<'${engine}'>`,
        [],
        ['Write'],
      );
      this.#info(node, `${exported} becomes Write<'${engine}'>`);
      this.#warn(
        node,
        `Write<'${engine}'> gets a ${database}, no longer a ${argument}, so the function it types stays; in its body, read the ${argument} from .${member} by hand.`,
      );
      return true;
    }
    return false;
  }

  /** The engine argument of ConsumerGroup, PartitionContext or CheckpointStore. */
  #generic(node: ts.Node): void {
    const [target, typeArguments] = ts.isTypeReferenceNode(node)
      ? [node.typeName, node.typeArguments]
      : ts.isExpressionWithTypeArguments(node) ||
          ts.isNewExpression(node) ||
          ts.isCallExpression(node)
        ? [node.expression, node.typeArguments]
        : [undefined, undefined];
    if (target === undefined || typeArguments === undefined) return;
    const generic = this.#resolve(target);
    if (!isGeneric(generic)) return;
    const argument = typeArguments.at(generic === 'PartitionContext' ? 1 : 0);
    if (argument === undefined) return;
    this.#handled.add(argument);
    this.#engineArgument(generic, argument);
  }

  #engineArgument(generic: Generic, argument: ts.TypeNode): void {
    if (argument.kind === ts.SyntaxKind.NeverKeyword) {
      this.#replace(argument, "'sqlite'", []);
      this.#info(
        argument,
        `${shape(generic, 'never')} becomes ${shape(generic, "'sqlite'")}, the engine of the SQLite store in memory that replaces MemoryCheckpointStore`,
      );
      return;
    }
    if (
      ts.isTypeReferenceNode(argument) &&
      ts.isIdentifier(argument.typeName) &&
      argument.typeArguments === undefined
    ) {
      const exported = this.#resolve(argument.typeName);
      if (isWrite(exported)) {
        const engine = engineOf[exported];
        this.#replace(argument, `'${engine}'`, []);
        this.#info(
          argument,
          `${shape(generic, exported)} becomes ${shape(generic, `'${engine}'`)}`,
        );
        return;
      }
      const parameter = typeParameter(argument.typeName);
      if (parameter === undefined || namesEngine(parameter, this.#source))
        return;
    } else if (
      argument.kind !== ts.SyntaxKind.UnknownKeyword &&
      argument.kind !== ts.SyntaxKind.AnyKeyword &&
      !this.#holdsWrite(argument)
    )
      return;
    const example =
      this.#engine === undefined
        ? `${shape(generic, "'sqlite'")}, ${shape(generic, "'postgres'")} or ${shape(generic, "'sqlserver'")}`
        : shape(generic, `'${this.#engine}'`);
    this.#warn(
      argument,
      `${shape(generic, this.#text(argument))} names no engine, so it stays; a store is invariant in its engine: name it, as ${example}, or take a type parameter E extends Engine of '${checkpoint}' and write ${shape(generic, 'E')} by hand.`,
    );
  }

  #holdsWrite(node: ts.Node): boolean {
    if (ts.isTypeReferenceNode(node) && isWrite(this.#resolve(node.typeName)))
      return true;
    return (
      ts.forEachChild(node, (child) => this.#holdsWrite(child) || undefined) ??
      false
    );
  }

  /** A use of a gone export that no rewrite above took. */
  #goneUse(node: ts.Identifier): void {
    const gone = this.#bindings.get(node.text);
    if (!isGone(gone)) return;
    const parent = node.parent;
    if (
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node) ||
      ts.isImportSpecifier(parent) ||
      ts.isImportClause(parent)
    )
      return;
    const engine = engineOf[gone];
    const step = isWrite(gone)
      ? `use Write<'${engine}'> of '${checkpoint}'`
      : `use CheckpointStore of '${checkpoint}' over a ${engines[engine].database} of '${moduleOf[engines[engine].database]}'`;
    this.#warn(
      node,
      `uses ${gone}, which @zukhruf/checkpoint no longer exports, so it stays; ${step} by hand.`,
    );
  }

  /** `import * as m from '<gone subpath>'` reads a store this cannot follow. */
  #namespaceImport(node: ts.ImportDeclaration): void {
    const bindings = node.importClause?.namedBindings;
    if (
      !isGoneModule(node.moduleSpecifier) ||
      bindings === undefined ||
      !ts.isNamespaceImport(bindings)
    )
      return;
    this.#warn(
      node,
      `imports ${moduleName(node)} as a namespace, a subpath that @zukhruf/checkpoint no longer has, so it stays; import CheckpointStore from '${checkpoint}' and build it over a Database of @zukhruf/database by hand.`,
    );
  }

  /** The export that an identifier of the file names through its import. */
  #resolve(node: ts.Node): Export | undefined {
    return ts.isIdentifier(node) ? this.#bindings.get(node.text) : undefined;
  }

  #text(node: ts.Node): string {
    return node.getText(this.#source);
  }

  #replace(
    node: ts.Node,
    text: string,
    values: readonly Needed[],
    types: readonly Needed[] = [],
  ): void {
    replaceNode(this.changes, this.#source, node, text);
    for (const each of types)
      if (!this.needed.has(each)) this.needed.set(each, 'type');
    for (const each of values) this.needed.set(each, 'value');
  }

  #where(node: ts.Node): string {
    const { line } = this.#source.getLineAndCharacterOfPosition(
      node.getStart(this.#source),
    );
    return `${this.#path}:${line + 1}`;
  }

  #info(node: ts.Node, message: string): void {
    logger.info(`${name}: ${this.#where(node)} ${message}`);
  }

  #warn(node: ts.Node, message: string): void {
    logger.warn(`${name}: ${this.#where(node)} ${message}`);
  }

  #byHand(node: ts.Node, what: string, step: string): void {
    const callee =
      ts.isNewExpression(node) || ts.isCallExpression(node)
        ? node.expression
        : node;
    this.#handled.add(
      ts.isPropertyAccessExpression(callee) ? callee.expression : callee,
    );
    this.#warn(node, `${what}, so it stays; ${step} by hand.`);
  }
}

/** `ConsumerGroup<E>`, or `PartitionContext<P, E>`, with `engine` as E. */
function shape(generic: Generic, engine: string): string {
  return generic === 'PartitionContext'
    ? `PartitionContext<P, ${engine}>`
    : `${generic}<${engine}>`;
}

/** The type parameter in scope that an identifier names, if any. */
function typeParameter(
  identifier: ts.Identifier,
): ts.TypeParameterDeclaration | undefined {
  for (
    let node: ts.Node = identifier;
    !ts.isSourceFile(node);
    node = node.parent
  ) {
    if (
      !ts.isClassLike(node) &&
      !ts.isInterfaceDeclaration(node) &&
      !ts.isTypeAliasDeclaration(node) &&
      !ts.isFunctionLike(node)
    )
      continue;
    const found = node.typeParameters?.find(
      (parameter) => parameter.name.text === identifier.text,
    );
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A type parameter constrained to the engines, as code of the new API has. */
function namesEngine(
  parameter: ts.TypeParameterDeclaration,
  source: ts.SourceFile,
): boolean {
  return (
    parameter.constraint !== undefined &&
    /\bEngine\b|(['"])(?:sqlite|postgres|sqlserver)\1/.test(
      parameter.constraint.getText(source),
    )
  );
}

/**
 * The text of an expression that names one connection each time it is read:
 * an identifier, or a chain of property reads from one or from `this`.
 */
function connectionKey(
  node: ts.Expression,
  source: ts.SourceFile,
): string | undefined {
  let base: ts.Expression = node;
  while (ts.isPropertyAccessExpression(base)) base = base.expression;
  return ts.isIdentifier(base) || base.kind === ts.SyntaxKind.ThisKeyword
    ? node.getText(source)
    : undefined;
}

function isGone(exported: Export | undefined): exported is Gone {
  return exported !== undefined && Object.hasOwn(engineOf, exported);
}

function isStore(exported: Export | undefined): exported is Store {
  return (
    exported === 'SqliteCheckpointStore' ||
    exported === 'PostgresCheckpointStore' ||
    exported === 'SqlServerCheckpointStore' ||
    exported === 'MemoryCheckpointStore'
  );
}

function isWrite(exported: Export | undefined): exported is WriteType {
  return (
    exported === 'SqliteWrite' ||
    exported === 'PostgresWrite' ||
    exported === 'SqlServerWrite'
  );
}

function isGeneric(exported: Export | undefined): exported is Generic {
  return (
    exported === 'CheckpointStore' ||
    exported === 'ConsumerGroup' ||
    exported === 'PartitionContext'
  );
}

/** The local name of each export this migration rewrites, to that export. */
function bindings(source: ts.SourceFile): ReadonlyMap<string, Export> {
  const found = new Map<string, Export>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const exported = exportsOf.get(moduleName(statement) ?? '');
    const named = statement.importClause?.namedBindings;
    if (
      exported === undefined ||
      named === undefined ||
      !ts.isNamedImports(named)
    )
      continue;
    for (const element of named.elements) {
      const imported = (element.propertyName ?? element.name).text;
      const known = exported.values().find((each) => each === imported);
      if (known !== undefined) found.set(element.name.text, known);
    }
  }
  return found;
}

/**
 * The imports that the rewritten file needs: each gone export whose name the
 * file no longer uses leaves its import, and each name the new code uses is
 * imported, as a value or as a type, into an import of its module when the
 * file has one.
 */
function importChanges(
  source: ts.SourceFile,
  needed: ReadonlyMap<Needed, Use>,
  names: LocalNames,
): StringChange[] {
  const used = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined)
      return;
    if (ts.isIdentifier(node)) used.add(node.text);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const imports = source.statements.filter(ts.isImportDeclaration);
  const missing = new Map(needed);
  const changes: StringChange[] = [];
  const deleted = new Set<ts.ImportDeclaration>();
  for (const declaration of imports) {
    const module = moduleName(declaration);
    const clause = declaration.importClause;
    const named = clause?.namedBindings;
    if (
      module === undefined ||
      clause === undefined ||
      named === undefined ||
      !ts.isNamedImports(named)
    )
      continue;
    const typeOnlyClause = clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
    const elements = named.elements.map((element) => ({
      imported: (element.propertyName ?? element.name).text,
      local: element.name.text,
      typeOnly: typeOnlyClause || element.isTypeOnly,
      text: element.getText(source),
    }));
    const exported = exportsOf.get(module);
    const kept = elements.filter(
      (element) =>
        exported === undefined ||
        !isGone(exported.values().find((each) => each === element.imported)) ||
        used.has(element.local),
    );
    let asValue = false;
    for (const [neededName, use] of missing) {
      if (moduleOf[neededName] !== module) continue;
      const local = names.local(neededName);
      const present = kept.find(
        (element) => element.imported === neededName && element.local === local,
      );
      if (present === undefined && typeOnlyClause && use === 'value') continue;
      if (present === undefined)
        kept.push({
          imported: neededName,
          local,
          typeOnly: use === 'type',
          text: specifier(neededName, local),
        });
      else if (present.typeOnly && use === 'value') {
        present.typeOnly = false;
        asValue = true;
      }
      missing.delete(neededName);
    }
    if (
      kept.length === elements.length &&
      !asValue &&
      kept.every((element, index) => element === elements[index])
    )
      continue;
    if (kept.length === 0 && clause.name === undefined) {
      changes.push(deleteLines(source, declaration));
      deleted.add(declaration);
      continue;
    }
    const typeOnly =
      typeOnlyClause && kept.every((element) => element.typeOnly);
    const specifiers = kept.map((element) => {
      const bare = element.text.replace(/^type\s+/, '');
      return element.typeOnly && !typeOnly ? `type ${bare}` : bare;
    });
    const head = [
      'import',
      typeOnly ? 'type' : undefined,
      clause.name === undefined ? undefined : `${clause.name.text},`,
    ]
      .filter((part) => part !== undefined)
      .join(' ');
    replaceNode(
      changes,
      source,
      declaration,
      `${head} { ${specifiers.join(', ')} } from ${declaration.moduleSpecifier.getText(source)};`,
    );
  }
  const added = Map.groupBy(
    [...missing].toSorted(
      ([a], [b]) =>
        moduleOf[a].localeCompare(moduleOf[b]) || a.localeCompare(b),
    ),
    ([neededName]) => moduleOf[neededName],
  )
    .entries()
    .map(([module, group]) =>
      group.every(([, use]) => use === 'type')
        ? `import type { ${group.map(([each]) => specifier(each, names.local(each))).join(', ')} } from '${module}';`
        : `import { ${group.map(([each, use]) => `${use === 'type' ? 'type ' : ''}${specifier(each, names.local(each))}`).join(', ')} } from '${module}';`,
    )
    .toArray();
  if (added.length > 0) {
    const last = imports.findLast((declaration) => !deleted.has(declaration));
    const first = imports[0];
    if (last === undefined)
      changes.push({
        type: ChangeType.Insert,
        index:
          first === undefined
            ? 0
            : source.text.lastIndexOf('\n', first.getStart(source) - 1) + 1,
        text: `${added.join('\n')}\n`,
      });
    else
      changes.push({
        type: ChangeType.Insert,
        index: last.getEnd(),
        text: `\n${added.join('\n')}`,
      });
  }
  return changes;
}

/** The import specifier of an export under a local name. */
function specifier(imported: string, local: string): string {
  return imported === local ? imported : `${imported} as ${local}`;
}

function replaceNode(
  changes: StringChange[],
  source: ts.SourceFile,
  node: ts.Node,
  text: string,
): void {
  const start = node.getStart(source);
  changes.push(
    { type: ChangeType.Delete, start, length: node.getEnd() - start },
    { type: ChangeType.Insert, index: start, text },
  );
}

/**
 * The change that deletes a statement: with its whole line when the line
 * holds nothing else, else the statement alone.
 */
function deleteLines(source: ts.SourceFile, node: ts.Node): StringChange {
  const text = source.text;
  const start = node.getStart(source);
  const end = node.getEnd();
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const newline = text.indexOf('\n', end);
  const lineEnd = newline === -1 ? text.length : newline + 1;
  const alone =
    text.slice(lineStart, start).trim() === '' &&
    text.slice(end, lineEnd).trim() === '';
  return alone
    ? { type: ChangeType.Delete, start: lineStart, length: lineEnd - lineStart }
    : { type: ChangeType.Delete, start, length: end - start };
}

type Member = ts.PropertyAssignment | ts.ShorthandPropertyAssignment;

/**
 * Each key of an object literal to its member, in their order: undefined for
 * any other value, and for a literal with a spread, a method or a computed
 * key, whose keys this cannot know.
 */
function members(
  node: ts.Expression | undefined,
): ReadonlyMap<string, Member> | undefined {
  if (node === undefined || !ts.isObjectLiteralExpression(node))
    return undefined;
  const found = new Map<string, Member>();
  for (const member of node.properties) {
    if (
      !(
        ts.isPropertyAssignment(member) ||
        ts.isShorthandPropertyAssignment(member)
      ) ||
      !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
    )
      return undefined;
    found.set(member.name.text, member);
  }
  return found;
}

function initializer(member: Member | undefined): ts.Expression | undefined {
  if (member === undefined) return undefined;
  return ts.isPropertyAssignment(member) ? member.initializer : member.name;
}

function goneModule(node: ts.ExportDeclaration | ts.CallExpression): string {
  const specifier = ts.isExportDeclaration(node)
    ? node.moduleSpecifier
    : node.arguments[0];
  return specifier !== undefined && ts.isStringLiteral(specifier)
    ? specifier.text
    : '';
}

function moduleName(node: ts.ImportDeclaration): string | undefined {
  return ts.isStringLiteral(node.moduleSpecifier)
    ? node.moduleSpecifier.text
    : undefined;
}

function isGoneModule(node: ts.Node | undefined): boolean {
  return (
    node !== undefined && ts.isStringLiteral(node) && goneModules.has(node.text)
  );
}

/**
 * The nearest package.json up from each file that imports @zukhruf/database
 * or @zukhruf/sqlite-open now, of those that declare @zukhruf/checkpoint or
 * @zukhruf/database, gets each of the two that the file imports at the range
 * and in the section of its @zukhruf/checkpoint.
 */
function addDependencies(
  tree: Tree,
  importers: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  const manifests = new Map<string, Set<string>>();
  for (const [path, packages] of importers) {
    const manifest = declaringManifest(tree, path);
    if (manifest === undefined) {
      for (const dependency of packages)
        logger.warn(
          `${name}: ${path} imports ${dependency}, and no package.json up from it declares @zukhruf/checkpoint or @zukhruf/database; add ${dependency} to its package.json at the version of @zukhruf/checkpoint it installs by hand.`,
        );
      continue;
    }
    manifests.set(
      manifest,
      new Set([...(manifests.get(manifest) ?? []), ...packages]),
    );
  }
  for (const [path, packages] of [...manifests].toSorted(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    const added: string[] = [];
    updateJsonIfChanged<Manifest>(tree, path, (manifest) => {
      const section = sections.find(
        (each) => manifest[each]?.[checkpoint] !== undefined,
      );
      const range =
        section === undefined ? undefined : manifest[section]?.[checkpoint];
      if (section === undefined || range === undefined) return;
      for (const dependency of addedPackages) {
        if (
          !packages.has(dependency) ||
          sections.some((each) => manifest[each]?.[dependency] !== undefined)
        )
          continue;
        manifest[section] = sortedKeys({
          ...manifest[section],
          [dependency]: range,
        });
        added.push(
          `gets ${dependency} ${range} in ${section}, the range of its @zukhruf/checkpoint`,
        );
      }
    });
    for (const each of added)
      logger.info(`${name}: ${path} ${each}; run npm install`);
  }
}

function declaringManifest(tree: Tree, file: string): string | undefined {
  let directory = posix.dirname(file);
  for (;;) {
    const path = joinPathFragments(directory, 'package.json');
    if (tree.exists(path)) {
      const manifest = readJson<Manifest>(tree, path);
      if (
        [checkpoint, '@zukhruf/database'].some((dependency) =>
          sections.some(
            (section) => manifest[section]?.[dependency] !== undefined,
          ),
        )
      )
        return path;
    }
    if (directory === '.' || directory === '') return undefined;
    directory = posix.dirname(directory);
  }
}

function sortedKeys(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).toSorted(([a], [b]) => a.localeCompare(b)),
  );
}
