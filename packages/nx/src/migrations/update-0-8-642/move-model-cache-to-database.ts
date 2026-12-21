import { ChangeType, type Tree, applyChangesToString } from '@nx/devkit';
import * as ts from 'typescript';

import type { FileRewrite } from '../typescript-rewrite/file-rewrite.ts';
import { rewriteTypeScript } from '../typescript-rewrite/rewrite-typescript.ts';
import { SqliteDatabaseWraps } from '../typescript-rewrite/sqlite-database-wraps.ts';
import {
  importBindings,
  initializer,
  loadedModule,
  members,
  moduleName,
  statementCall,
} from '../typescript-rewrite/syntax.ts';

const name = 'move-model-cache-to-database';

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

/** A name the new code needs, by the module that exports it. */
type Needed =
  'ModelCacheStore' | 'SqliteDatabase' | 'SqlServerDatabase' | 'open';

const moduleOf: Readonly<Record<Needed, string>> = {
  ModelCacheStore: modelMiddleware,
  SqliteDatabase: sqliteDatabase,
  SqlServerDatabase: sqlServerDatabase,
  open: sqliteOpen,
};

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
 * that the file then wraps in more than one SqliteDatabase is a next step; the
 * imports follow, each under the name ImportAdder gives it (an alias, a next step,
 * when the file binds that name otherwise), and the nearest package.json that declares
 * @zukhruf/model-middleware, @zukhruf/embeddings, @zukhruf/vector-decisions
 * or @zukhruf/event-detection gets @zukhruf/database, and
 * @zukhruf/sqlite-open when the file opens one, at that range. A use this
 * cannot rewrite for sure stays, and is a next step with its file, its line and the
 * step to take by hand. Each change is a next step.
 */
export default async function moveModelCacheToDatabase(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return rewriteTypeScript(tree, {
    name,
    reads: exportsOf.keys(),
    imports: moduleOf,
    removed: new Map([...storeModules].map((module) => [module, goneStores])),
    dependencies: {
      rangeOf: rangeSources,
      onto: '@zukhruf/database',
      alongside: [sqliteOpen],
    },
    rewrite: (file) => {
      const rewrite = new Rewrite(file);
      rewrite.visit(file.source);
      rewrite.finish();
    },
  });
}

/** The rewrites of one file, from its first parse. */
class Rewrite {
  readonly #file: FileRewrite<Needed>;
  readonly #bindings: ReadonlyMap<string, Export>;
  readonly #importsSqliteDatabase: boolean;
  readonly #wraps: SqliteDatabaseWraps<Needed>;

  constructor(file: FileRewrite<Needed>) {
    this.#file = file;
    const { source } = file;
    this.#bindings = importBindings(source, exportsOf);
    this.#wraps = new SqliteDatabaseWraps(file);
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
    const loaded = loadedModule(node);
    if (loaded !== undefined && goneModules.has(loaded)) {
      this.#file.nextStep(
        node,
        `names '${loaded}', a subpath that @zukhruf/model-middleware no longer has, so it stays; import ModelCacheStore from '${modelMiddleware}' and build it over a Database of @zukhruf/database by hand.`,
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
    this.#wraps.warnRewrapped();
  }

  /** `<declaration>.apply(…);` or `.check(…);` alone in a block: the statement goes. */
  #dropApply(statement: ts.ExpressionStatement): boolean {
    const call = statementCall(statement);
    if (call === undefined) return false;
    const { receiver, method } = call;
    if (method !== 'apply' && method !== 'check') return false;
    const declaration = this.#declaration(receiver);
    if (declaration === undefined) return false;
    if (!this.#file.deleteStatement(statement)) return false;
    this.#file.nextStep(
      statement,
      `drops ${declaration.text}.${method}(…): ${declaration.owner} provisions its own tables at its first operation`,
    );
    return true;
  }

  /** Any other use of a declaration stays and is a next step. */
  #declarationUse(
    node: ts.PropertyAccessExpression | ts.CallExpression,
  ): boolean {
    const declaration = this.#declaration(node);
    if (declaration === undefined) return false;
    this.#file.nextStep(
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
   * text a next step names and the class that provisions the tables now.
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
          this.#file.byHand(
            node,
            `new SqliteModelCacheStore(…) takes options other than { database, table }`,
            `build new ModelCacheStore(new SqliteDatabase(<its DatabaseSync>), { table: <its table> }) of '${modelMiddleware}' and '${sqliteDatabase}'`,
          );
          return false;
        }
        this.#file.replace(
          node,
          `new ${this.#file.imports.value('ModelCacheStore')}(new ${this.#file.imports.value('SqliteDatabase')}(${this.#file.text(database)}), { table: ${this.#file.text(table)} })`,
        );
        this.#wraps.add(database, node);
        this.#file.nextStep(
          node,
          'new SqliteModelCacheStore({ database, table }) becomes new ModelCacheStore(new SqliteDatabase(database), { table })',
        );
        return true;
      }
      case 'MemoryModelCacheStore': {
        if (args.length > 0) {
          this.#file.byHand(
            node,
            'new MemoryModelCacheStore(…) takes arguments',
            `build new ModelCacheStore(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }) of '${modelMiddleware}', '${sqliteDatabase}' and '${sqliteOpen}'`,
          );
          return false;
        }
        this.#file.replace(
          node,
          `new ${this.#file.imports.value('ModelCacheStore')}(new ${this.#file.imports.value('SqliteDatabase')}(${this.#file.imports.value('open')}(':memory:')), { table: 'model_cache' })`,
        );
        this.#file.nextStep(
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
          this.#file.byHand(
            node,
            `new ${constructed}(…) takes its database from options this cannot read`,
            `pass new SqliteDatabase(<the DatabaseSync>) of '${sqliteDatabase}' as the first argument and the other options as the second`,
          );
          return false;
        }
        const rest = [...options]
          .filter(([key]) => key !== 'database')
          .map(([, member]) => this.#rewritten(member));
        this.#file.replace(
          node,
          `new ${this.#file.text(node.expression)}(new ${this.#file.imports.value('SqliteDatabase')}(${this.#file.text(database)}), { ${rest.join(', ')} })`,
        );
        this.#wraps.add(database, node);
        this.#file.nextStep(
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
      this.#file.byHand(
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
      this.#file.byHand(
        call,
        'SqlServerModelCacheStore.open(…) takes options other than { queryable, table }',
        step,
      );
      return false;
    }
    if (!ts.isStringLiteralLike(table)) {
      this.#file.byHand(
        call,
        `SqlServerModelCacheStore.open(…) takes its table from ${this.#file.text(table)}, not a string literal`,
        step,
      );
      return false;
    }
    const parts = /^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(
      table.text,
    );
    if (parts === null) {
      this.#file.byHand(
        call,
        `SqlServerModelCacheStore.open(…) names the table ${this.#file.text(table)}, which is not <schema>.<name>: the old store refused it`,
        step,
      );
      return false;
    }
    const quote = this.#file.text(table).startsWith('"') ? '"' : "'";
    this.#file.replace(
      node,
      `new ${this.#file.imports.value('ModelCacheStore')}(new ${this.#file.imports.value('SqlServerDatabase')}(${this.#file.text(queryable)}, { schema: ${quote}${parts[1]}${quote} }), { table: ${quote}${parts[2]}${quote} })`,
    );
    this.#file.nextStep(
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
      this.#file.byHand(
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
      this.#file.byHand(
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
      value.expression.text === this.#file.imports.local('SqliteDatabase')
    )
      return false;
    if (this.#importsSqliteDatabase) {
      this.#file.byHand(
        node,
        `DecisionService.load(…) takes database: ${this.#file.text(value)} in a file that imports SqliteDatabase already, so it may be one`,
        `if it is a DatabaseSync, ${step}`,
      );
      return false;
    }
    const wrapper = this.#file.imports.value('SqliteDatabase');
    if (ts.isShorthandPropertyAssignment(property))
      this.#file.replace(
        property,
        `database: new ${wrapper}(${property.name.text})`,
      );
    else this.#file.replace(value, `new ${wrapper}(${this.#file.text(value)})`);
    this.#wraps.add(value, node);
    this.#file.nextStep(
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
      this.#file.handled.add(type.expression);
      const owner = clause.parent;
      const named = owner.name === undefined ? 'a class' : owner.name.text;
      this.#file.nextStep(
        type,
        `${named} implements ModelCacheStore, which is a class now and no interface, so it stays; keep the cache in a table of a Database of @zukhruf/database by hand: new ModelCacheStore(database, { table }).`,
      );
    }
  }

  /** A use of a gone store that no rewrite above took. */
  #goneStoreUse(node: ts.Identifier): void {
    if (this.#file.handled.has(node)) return;
    const store = this.#bindings.get(node.text);
    if (store === undefined || !goneStores.has(store)) return;
    const parent = node.parent;
    if (
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node) ||
      ts.isImportSpecifier(parent)
    )
      return;
    this.#file.nextStep(
      node,
      `uses ${store}, which @zukhruf/model-middleware no longer exports, so it stays; replace it with ModelCacheStore of '${modelMiddleware}' over a Database of @zukhruf/database by hand.`,
    );
  }

  /** `import * as m from '<gone subpath>'` reads a store this cannot follow. */
  #goneImport(node: ts.ImportDeclaration): void {
    const bindings = node.importClause?.namedBindings;
    if (
      !goneModules.has(moduleName(node) ?? '') ||
      bindings === undefined ||
      !ts.isNamespaceImport(bindings)
    )
      return;
    this.#file.nextStep(
      node,
      `imports ${moduleName(node)} as a namespace, a subpath that @zukhruf/model-middleware no longer has, so it stays; import ModelCacheStore from '${modelMiddleware}' and build it over a Database of @zukhruf/database by hand.`,
    );
  }

  /** The export that an identifier of the file names through its import. */
  #resolve(node: ts.Node): Export | undefined {
    return ts.isIdentifier(node) ? this.#bindings.get(node.text) : undefined;
  }

  /**
   * The text of a node with the rewrites inside it, for a rewrite that
   * replaces the node around it: an option of an EventDetector can build a
   * Collection (#9213).
   */
  #rewritten(node: ts.Node): string {
    const outer = this.#file.changes.length;
    this.visit(node);
    const start = node.getStart(this.#file.source);
    const inner = this.#file.changes
      .splice(outer)
      .map((change) =>
        change.type === ChangeType.Insert
          ? { ...change, index: change.index - start }
          : { ...change, start: change.start - start },
      );
    return applyChangesToString(this.#file.text(node), inner);
  }
}
