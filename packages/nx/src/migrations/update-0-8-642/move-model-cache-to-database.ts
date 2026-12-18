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

const name = 'move-model-cache-to-database';

const SOURCE = /\.[cm]?tsx?$/;

const modelMiddleware = '@zukhruf/model-middleware';
const sqliteDatabase = '@zukhruf/database/sqlite';
const sqlServerDatabase = '@zukhruf/database/sqlserver';
const sqliteOpen = '@zukhruf/sqlite-open';

/** The modules that exported the store classes before 0.8.638. */
const storeModules = new Set([
  modelMiddleware,
  `${modelMiddleware}/sqlite`,
  `${modelMiddleware}/sqlserver`,
]);

/** The subpaths that @zukhruf/model-middleware 0.8.638 no longer has. */
const goneModules = new Set([
  `${modelMiddleware}/sqlite`,
  `${modelMiddleware}/sqlserver`,
]);

/** The stores that @zukhruf/model-middleware 0.8.638 no longer exports. */
const goneStores = new Set([
  'SqliteModelCacheStore',
  'SqlServerModelCacheStore',
  'MemoryModelCacheStore',
]);

/** An export this migration rewrites, by the module it comes from. */
type Export =
  | 'SqliteModelCacheStore'
  | 'SqlServerModelCacheStore'
  | 'MemoryModelCacheStore'
  | 'ModelCacheStore'
  | 'Collection'
  | 'DecisionService'
  | 'EventDetector';

const storeExports: ReadonlySet<Export> = new Set<Export>([
  'SqliteModelCacheStore',
  'SqlServerModelCacheStore',
  'MemoryModelCacheStore',
  'ModelCacheStore',
]);

const exportsOf = new Map<string, ReadonlySet<Export>>([
  ...[...storeModules].map((module) => [module, storeExports] as const),
  ['@zukhruf/embeddings', new Set<Export>(['Collection'])],
  ['@zukhruf/vector-decisions', new Set<Export>(['DecisionService'])],
  ['@zukhruf/event-detection', new Set<Export>(['EventDetector'])],
]);

/** The packages whose range a project's @zukhruf/database takes, in order. */
const rangeSources = [
  modelMiddleware,
  '@zukhruf/embeddings',
  '@zukhruf/vector-decisions',
  '@zukhruf/event-detection',
] as const;

const sections = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
] as const;

type Manifest = Partial<
  Record<(typeof sections)[number], Record<string, string>>
>;

/** A name the new code needs, by the module that exports it. */
type Needed =
  'ModelCacheStore' | 'SqliteDatabase' | 'SqlServerDatabase' | 'open';

const moduleOf: Readonly<Record<Needed, string>> = {
  ModelCacheStore: modelMiddleware,
  SqliteDatabase: sqliteDatabase,
  SqlServerDatabase: sqlServerDatabase,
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
 * @zukhruf/model-middleware, @zukhruf/embeddings, @zukhruf/vector-decisions,
 * @zukhruf/event-detection and @zukhruf/database 0.8.638 put the model cache
 * and the detector's tables in a @zukhruf/database Database, which provisions
 * them at the first operation (zukhruf root ADR 0016). In each TypeScript file
 * of the repo: a statement that applies or checks the declaration of
 * SqliteModelCacheStore, SqlServerModelCacheStore, Collection,
 * DecisionService or EventDetector goes; each SqliteModelCacheStore, awaited
 * SqlServerModelCacheStore.open and MemoryModelCacheStore becomes a
 * ModelCacheStore over a SqliteDatabase or a SqlServerDatabase, the one of
 * MemoryModelCacheStore over open(':memory:') of @zukhruf/sqlite-open, which
 * zukhruf/no-raw-database-sync of @zukhruf/eslint asks for; a Collection,
 * an EventDetector and DecisionService.load take a SqliteDatabase, a
 * Collection built inside the options of an EventDetector too; a connection
 * that the file then wraps in more than one SqliteDatabase is logged; the
 * imports follow, each under the name LocalNames gives it (an alias, logged,
 * when the file binds that name otherwise), and the nearest package.json that declares
 * @zukhruf/model-middleware, @zukhruf/embeddings, @zukhruf/vector-decisions
 * or @zukhruf/event-detection gets @zukhruf/database, and
 * @zukhruf/sqlite-open when the file opens one, at that range. A use this
 * cannot rewrite for sure stays and is logged with its file, its line and the
 * step to take by hand. Each change is logged.
 */
export default async function moveModelCacheToDatabase(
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
    if (!exportsOf.keys().some((module) => before.includes(module))) return;
    const after = moveFile(path, before);
    if (after.text === before) return;
    tree.write(path, after.text);
    const packages = new Set(
      addedPackages.filter((added) =>
        after.needed
          .values()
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
): { text: string; needed: ReadonlySet<Needed> } {
  const source = ts.createSourceFile(
    path,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const rewrite = new Rewrite(path, source);
  rewrite.visit(source);
  rewrite.finish();
  if (rewrite.changes.length === 0) return { text: before, needed: new Set() };
  const moved = applyChangesToString(before, rewrite.changes);
  const next = ts.createSourceFile(path, moved, ts.ScriptTarget.Latest, true);
  for (const needed of rewrite.needed) {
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
  readonly needed = new Set<Needed>();
  readonly names: LocalNames;
  readonly #path: string;
  readonly #source: ts.SourceFile;
  readonly #bindings: ReadonlyMap<string, Export>;
  readonly #importsSqliteDatabase: boolean;
  /** The identifiers a warning already names, so the catch-all skips them. */
  readonly #named = new Set<ts.Node>();
  /** Each connection this wraps in a new SqliteDatabase, to its sites. */
  readonly #wrapped = new Map<string, ts.Node[]>();

  constructor(path: string, source: ts.SourceFile) {
    this.#path = path;
    this.#source = source;
    this.#bindings = bindings(source);
    this.names = new LocalNames(source);
    this.#importsSqliteDatabase = source.statements.some(
      (statement) =>
        ts.isImportDeclaration(statement) &&
        moduleName(statement) === sqliteDatabase,
    );
  }

  visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      this.#goneImport(node);
      return;
    }
    if (
      (ts.isExportDeclaration(node) && isGone(node.moduleSpecifier)) ||
      (ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        isGone(node.arguments[0]))
    ) {
      this.#warn(
        node,
        `names '${goneModule(node)}', a subpath that @zukhruf/model-middleware no longer has, so it stays; import ModelCacheStore from '${modelMiddleware}' and build it over a Database of @zukhruf/database by hand.`,
      );
      return;
    }
    if (ts.isExpressionStatement(node) && this.#dropApply(node)) return;
    if (
      (ts.isPropertyAccessExpression(node) || ts.isCallExpression(node)) &&
      this.#declarationUse(node)
    )
      return;
    if (ts.isNewExpression(node) && this.#newExpression(node)) return;
    if (ts.isAwaitExpression(node) && this.#awaitedOpen(node)) return;
    if (ts.isCallExpression(node) && this.#call(node)) return;
    if (ts.isHeritageClause(node)) this.#implementsStore(node);
    if (ts.isIdentifier(node)) this.#goneStoreUse(node);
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
      `drops ${declaration.text}.${method}(…): ${declaration.owner} provisions its own tables at its first operation`,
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
      `uses ${declaration.text}, which is gone since ${declaration.owner} provisions its own tables at its first operation, so it stays; delete this use by hand.`,
    );
    if (ts.isCallExpression(node))
      for (const argument of node.arguments) this.visit(argument);
    return true;
  }

  /**
   * `X.declaration(…)` of a store, `Collection.declaration`,
   * `Collection.cacheDeclaration` or `DecisionService.declaration`, as the
   * text a log names and the class that provisions the tables now.
   */
  #declaration(
    node: ts.Expression,
  ): { text: string; owner: string } | undefined {
    if (ts.isCallExpression(node)) {
      if (!ts.isPropertyAccessExpression(node.expression)) return undefined;
      const owner = this.#resolve(node.expression.expression);
      if (
        node.expression.name.text !== 'declaration' ||
        (owner !== 'SqliteModelCacheStore' &&
          owner !== 'SqlServerModelCacheStore')
      )
        return undefined;
      return { text: `${owner}.declaration(…)`, owner: 'ModelCacheStore' };
    }
    if (!ts.isPropertyAccessExpression(node)) return undefined;
    const owner = this.#resolve(node.expression);
    const property = node.name.text;
    if (
      (owner === 'Collection' &&
        (property === 'declaration' || property === 'cacheDeclaration')) ||
      ((owner === 'DecisionService' || owner === 'EventDetector') &&
        property === 'declaration')
    )
      return { text: `${owner}.${property}`, owner };
    return undefined;
  }

  #newExpression(node: ts.NewExpression): boolean {
    const constructed = this.#resolve(node.expression);
    const args = node.arguments ?? [];
    switch (constructed) {
      case 'SqliteModelCacheStore': {
        const options = args.length === 1 ? members(args[0]) : undefined;
        const database = initializer(options?.get('database'));
        const table = initializer(options?.get('table'));
        if (
          options === undefined ||
          options.size !== 2 ||
          database === undefined ||
          table === undefined
        ) {
          this.#byHand(
            node,
            `new SqliteModelCacheStore(…) takes options other than { database, table }`,
            `build new ModelCacheStore(new SqliteDatabase(<its DatabaseSync>), { table: <its table> }) of '${modelMiddleware}' and '${sqliteDatabase}'`,
          );
          return false;
        }
        this.#replace(
          node,
          `new ${this.names.local('ModelCacheStore')}(new ${this.names.local('SqliteDatabase')}(${this.#text(database)}), { table: ${this.#text(table)} })`,
          ['ModelCacheStore', 'SqliteDatabase'],
        );
        this.#wrap(database, node);
        this.#info(
          node,
          'new SqliteModelCacheStore({ database, table }) becomes new ModelCacheStore(new SqliteDatabase(database), { table })',
        );
        return true;
      }
      case 'MemoryModelCacheStore': {
        if (args.length > 0) {
          this.#byHand(
            node,
            'new MemoryModelCacheStore(…) takes arguments',
            `build new ModelCacheStore(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }) of '${modelMiddleware}', '${sqliteDatabase}' and '${sqliteOpen}'`,
          );
          return false;
        }
        this.#replace(
          node,
          `new ${this.names.local('ModelCacheStore')}(new ${this.names.local('SqliteDatabase')}(${this.names.local('open')}(':memory:')), { table: 'model_cache' })`,
          ['ModelCacheStore', 'SqliteDatabase', 'open'],
        );
        this.#info(
          node,
          "new MemoryModelCacheStore() becomes new ModelCacheStore(new SqliteDatabase(open(':memory:')), { table: 'model_cache' })",
        );
        return true;
      }
      case 'Collection':
      case 'EventDetector': {
        if (args.length !== 1) return false;
        const options = members(args[0]);
        const database = initializer(options?.get('database'));
        if (options === undefined || database === undefined) {
          this.#byHand(
            node,
            `new ${constructed}(…) takes its database from options this cannot read`,
            `pass new SqliteDatabase(<the DatabaseSync>) of '${sqliteDatabase}' as the first argument and the other options as the second`,
          );
          return false;
        }
        const rest = [...options]
          .filter(([key]) => key !== 'database')
          .map(([, member]) => this.#rewritten(member));
        this.#replace(
          node,
          `new ${this.#text(node.expression)}(new ${this.names.local('SqliteDatabase')}(${this.#text(database)}), { ${rest.join(', ')} })`,
          ['SqliteDatabase'],
        );
        this.#wrap(database, node);
        this.#info(
          node,
          `new ${constructed}({ database, … }) becomes new ${constructed}(new SqliteDatabase(database), { … })`,
        );
        return true;
      }
      default:
        return false;
    }
  }

  /** `await SqlServerModelCacheStore.open({ queryable, table: 'schema.name' })`. */
  #awaitedOpen(node: ts.AwaitExpression): boolean {
    const call = node.expression;
    if (!ts.isCallExpression(call) || !this.#isOpen(call)) return false;
    if (!this.#moveOpen(node, call))
      for (const argument of call.arguments) this.visit(argument);
    return true;
  }

  #moveOpen(node: ts.AwaitExpression, call: ts.CallExpression): boolean {
    const step = `build new ModelCacheStore(new SqlServerDatabase(<its queryable>, { schema: '<the schema of the table>' }), { table: '<the table>' }) of '${modelMiddleware}' and '${sqlServerDatabase}'`;
    const options =
      call.arguments.length === 1 ? members(call.arguments[0]) : undefined;
    if (options?.has('signal')) {
      this.#byHand(
        call,
        'SqlServerModelCacheStore.open(…) passes a signal, which ModelCacheStore takes on each get and set, since its constructor runs no query',
        `${step}, and pass the signal to each get and set`,
      );
      return false;
    }
    const queryable = initializer(options?.get('queryable'));
    const table = initializer(options?.get('table'));
    if (
      options === undefined ||
      options.size !== 2 ||
      queryable === undefined ||
      table === undefined
    ) {
      this.#byHand(
        call,
        'SqlServerModelCacheStore.open(…) takes options other than { queryable, table }',
        step,
      );
      return false;
    }
    if (!ts.isStringLiteralLike(table)) {
      this.#byHand(
        call,
        `SqlServerModelCacheStore.open(…) takes its table from ${table.getText(this.#source)}, not a string literal`,
        step,
      );
      return false;
    }
    const parts = /^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(
      table.text,
    );
    if (parts === null) {
      this.#byHand(
        call,
        `SqlServerModelCacheStore.open(…) names the table ${table.getText(this.#source)}, which is not <schema>.<name>: the old store refused it`,
        step,
      );
      return false;
    }
    const quote = table.getText(this.#source).startsWith('"') ? '"' : "'";
    this.#replace(
      node,
      `new ${this.names.local('ModelCacheStore')}(new ${this.names.local('SqlServerDatabase')}(${this.#text(queryable)}, { schema: ${quote}${parts[1]}${quote} }), { table: ${quote}${parts[2]}${quote} })`,
      ['ModelCacheStore', 'SqlServerDatabase'],
    );
    this.#info(
      node,
      `await SqlServerModelCacheStore.open({ queryable, table: '${table.text}' }) becomes new ModelCacheStore(new SqlServerDatabase(queryable, { schema: '${parts[1]}' }), { table: '${parts[2]}' })`,
    );
    return true;
  }

  #isOpen(call: ts.CallExpression): boolean {
    return (
      ts.isPropertyAccessExpression(call.expression) &&
      call.expression.name.text === 'open' &&
      this.#resolve(call.expression.expression) === 'SqlServerModelCacheStore'
    );
  }

  #call(node: ts.CallExpression): boolean {
    if (this.#isOpen(node)) {
      this.#byHand(
        node,
        'SqlServerModelCacheStore.open(…) is not awaited where it is called',
        `put new ModelCacheStore(new SqlServerDatabase(<its queryable>, { schema: '<the schema of the table>' }), { table: '<the table>' }) of '${modelMiddleware}' and '${sqlServerDatabase}' where its promise is awaited`,
      );
      return false;
    }
    if (
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== 'load' ||
      this.#resolve(node.expression.expression) !== 'DecisionService'
    )
      return false;
    const step = `pass database: new SqliteDatabase(<the DatabaseSync>) of '${sqliteDatabase}' to DecisionService.load`;
    const options =
      node.arguments.length === 1 ? members(node.arguments[0]) : undefined;
    const property = options?.get('database');
    if (options === undefined || property === undefined) {
      this.#byHand(
        node,
        'DecisionService.load(…) takes options with no database key of their own',
        step,
      );
      return false;
    }
    const value = initializer(property);
    if (
      ts.isNewExpression(value) &&
      ts.isIdentifier(value.expression) &&
      value.expression.text === this.names.local('SqliteDatabase')
    )
      return false;
    if (this.#importsSqliteDatabase) {
      this.#byHand(
        node,
        `DecisionService.load(…) takes database: ${value.getText(this.#source)} in a file that imports SqliteDatabase already, so it may be one`,
        `if it is a DatabaseSync, ${step}`,
      );
      return false;
    }
    const wrapper = this.names.local('SqliteDatabase');
    if (ts.isShorthandPropertyAssignment(property))
      this.#replace(
        property,
        `database: new ${wrapper}(${property.name.text})`,
        ['SqliteDatabase'],
      );
    else
      this.#replace(value, `new ${wrapper}(${this.#text(value)})`, [
        'SqliteDatabase',
      ]);
    this.#wrap(value, node);
    this.#info(
      node,
      'DecisionService.load({ database, … }) takes database: new SqliteDatabase(database)',
    );
    for (const member of options.values())
      if (member !== property) this.visit(member);
    return true;
  }

  /** `implements ModelCacheStore`: a host's own store has no replacement. */
  #implementsStore(clause: ts.HeritageClause): void {
    if (clause.token !== ts.SyntaxKind.ImplementsKeyword) return;
    for (const type of clause.types) {
      if (this.#resolve(type.expression) !== 'ModelCacheStore') continue;
      this.#named.add(type.expression);
      const owner = clause.parent;
      const named = owner.name === undefined ? 'a class' : owner.name.text;
      this.#warn(
        type,
        `${named} implements ModelCacheStore, which is a class now and no interface, so it stays; keep the cache in a table of a Database of @zukhruf/database by hand: new ModelCacheStore(database, { table }).`,
      );
    }
  }

  /** A use of a gone store that no rewrite above took. */
  #goneStoreUse(node: ts.Identifier): void {
    if (this.#named.has(node)) return;
    const store = this.#bindings.get(node.text);
    if (store === undefined || !goneStores.has(store)) return;
    const parent = node.parent;
    if (
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node) ||
      ts.isImportSpecifier(parent)
    )
      return;
    this.#warn(
      node,
      `uses ${store}, which @zukhruf/model-middleware no longer exports, so it stays; replace it with ModelCacheStore of '${modelMiddleware}' over a Database of @zukhruf/database by hand.`,
    );
  }

  /** `import * as m from '<gone subpath>'` reads a store this cannot follow. */
  #goneImport(node: ts.ImportDeclaration): void {
    const bindings = node.importClause?.namedBindings;
    if (
      !isGone(node.moduleSpecifier) ||
      bindings === undefined ||
      !ts.isNamespaceImport(bindings)
    )
      return;
    this.#warn(
      node,
      `imports ${moduleName(node)} as a namespace, a subpath that @zukhruf/model-middleware no longer has, so it stays; import ModelCacheStore from '${modelMiddleware}' and build it over a Database of @zukhruf/database by hand.`,
    );
  }

  /** The export that an identifier of the file names through its import. */
  #resolve(node: ts.Node): Export | undefined {
    return ts.isIdentifier(node) ? this.#bindings.get(node.text) : undefined;
  }

  #text(node: ts.Node): string {
    return node.getText(this.#source);
  }

  /**
   * The text of a node with the rewrites inside it, for a rewrite that
   * replaces the node around it: an option of an EventDetector can build a
   * Collection (#9213).
   */
  #rewritten(node: ts.Node): string {
    const outer = this.changes.length;
    this.visit(node);
    const start = node.getStart(this.#source);
    const inner = this.changes
      .splice(outer)
      .map((change) =>
        change.type === ChangeType.Insert
          ? { ...change, index: change.index - start }
          : { ...change, start: change.start - start },
      );
    return applyChangesToString(this.#text(node), inner);
  }

  /** Records a connection that `site` wraps in a new SqliteDatabase. */
  #wrap(connection: ts.Expression, site: ts.Node): void {
    const key = connectionKey(connection, this.#source);
    if (key !== undefined)
      this.#wrapped.set(key, [...(this.#wrapped.get(key) ?? []), site]);
  }

  #replace(node: ts.Node, text: string, needed: readonly Needed[]): void {
    replaceNode(this.changes, this.#source, node, text);
    for (const each of needed) this.needed.add(each);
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
    this.#named.add(
      ts.isPropertyAccessExpression(callee) ? callee.expression : callee,
    );
    this.#warn(node, `${what}, so it stays; ${step} by hand.`);
  }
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
 * The imports that the rewritten file needs: each gone store whose name the
 * file no longer uses leaves its import, and each name the new code uses is
 * imported as a value, into an import of its module when the file has one.
 */
function importChanges(
  source: ts.SourceFile,
  needed: ReadonlySet<Needed>,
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
  const missing = new Set(needed);
  const changes: StringChange[] = [];
  const added: string[] = [];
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
    const kept = elements.filter(
      (element) =>
        !storeModules.has(module) ||
        !goneStores.has(element.imported) ||
        used.has(element.local),
    );
    let asValue = false;
    for (const name of missing) {
      if (moduleOf[name] !== module) continue;
      const local = names.local(name);
      const present = kept.find(
        (element) => element.imported === name && element.local === local,
      );
      if (present === undefined && typeOnlyClause) continue;
      if (present === undefined)
        kept.push({
          imported: name,
          local,
          typeOnly: false,
          text: specifier(name, local),
        });
      else if (present.typeOnly) {
        present.typeOnly = false;
        asValue = true;
      }
      missing.delete(name);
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
    const specifiers = kept.map((element) =>
      element.typeOnly
        ? `type ${element.text.replace(/^type\s+/, '')}`
        : element.text.replace(/^type\s+/, ''),
    );
    const typeOnly =
      typeOnlyClause && kept.every((element) => element.typeOnly);
    const head = [
      'import',
      typeOnly ? 'type' : undefined,
      clause.name === undefined ? undefined : `${clause.name.text},`,
    ]
      .filter((part) => part !== undefined)
      .join(' ');
    const body = typeOnly
      ? specifiers.map((specifier) => specifier.replace(/^type\s+/, ''))
      : specifiers;
    replaceNode(
      changes,
      source,
      declaration,
      `${head} { ${body.join(', ')} } from ${declaration.moduleSpecifier.getText(source)};`,
    );
  }
  for (const name of [...missing].toSorted((a, b) =>
    moduleOf[a].localeCompare(moduleOf[b]),
  ))
    added.push(
      `import { ${specifier(name, names.local(name))} } from '${moduleOf[name]}';`,
    );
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

function initializer(member: Member): ts.Expression;
function initializer(member: Member | undefined): ts.Expression | undefined;
function initializer(member: Member | undefined): ts.Expression | undefined {
  if (member === undefined) return undefined;
  return ts.isPropertyAssignment(member) ? member.initializer : member.name;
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

function isGone(node: ts.Node | undefined): boolean {
  return (
    node !== undefined && ts.isStringLiteral(node) && goneModules.has(node.text)
  );
}

/**
 * The nearest package.json up from each file that imports @zukhruf/database
 * or @zukhruf/sqlite-open now, of those that declare
 * @zukhruf/model-middleware, @zukhruf/embeddings, @zukhruf/vector-decisions,
 * @zukhruf/event-detection or @zukhruf/database, gets
 * each of the two that the file imports at the range and in the section of
 * the first of the four it declares.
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
          `${name}: ${path} imports ${dependency}, and no package.json up from it declares ${rangeSources.join(', ')} or @zukhruf/database; add ${dependency} to its package.json at the version of @zukhruf/model-middleware it installs by hand.`,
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
      const declared = declaredRange(manifest);
      if (declared === undefined) return;
      const { source, section, range } = declared;
      for (const dependency of addedPackages) {
        if (
          !packages.has(dependency) ||
          sections.some(
            (section) => manifest[section]?.[dependency] !== undefined,
          )
        )
          continue;
        manifest[section] = sortedKeys({
          ...manifest[section],
          [dependency]: range,
        });
        added.push(
          `gets ${dependency} ${range} in ${section}, the range of its ${source}`,
        );
      }
    });
    for (const each of added)
      logger.info(`${name}: ${path} ${each}; run npm install`);
  }
}

/** The first of the range sources that a manifest declares, with its section and range. */
function declaredRange(manifest: Manifest):
  | {
      source: (typeof rangeSources)[number];
      section: (typeof sections)[number];
      range: string;
    }
  | undefined {
  for (const source of rangeSources)
    for (const section of sections) {
      const range = manifest[section]?.[source];
      if (range !== undefined) return { source, section, range };
    }
  return undefined;
}

function declaringManifest(tree: Tree, file: string): string | undefined {
  let directory = posix.dirname(file);
  for (;;) {
    const path = joinPathFragments(directory, 'package.json');
    if (tree.exists(path)) {
      const manifest = readJson<Manifest>(tree, path);
      if (
        [...rangeSources, '@zukhruf/database'].some((dependency) =>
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
