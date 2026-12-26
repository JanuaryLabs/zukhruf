import type { Tree } from '@nx/devkit';
import * as ts from 'typescript';

import type { FileRewrite } from '../typescript-rewrite/file-rewrite.ts';
import { rewriteTypeScript } from '../typescript-rewrite/rewrite-typescript.ts';
import {
  type Member,
  importBindings,
  initializer,
  loadedModule,
  members,
  moduleName,
  statementCall,
} from '../typescript-rewrite/syntax.ts';

const name = 'move-mutex-database-stores-to-database';

type Store = 'PostgresStore' | 'SqlServerStore';

type Removed =
  | 'PostgresSession'
  | 'PostgresStoreOptions'
  | 'SqlServerSession'
  | 'SqlServerStoreOptions';

type Export = Store | Removed;

/**
 * The modules of @zukhruf/mutex 0.8.70 that this reads, and their exports
 * that the new API changes: an import of one goes when the file no longer
 * reads it.
 */
const mutexExports = new Map<string, ReadonlySet<Export>>([
  [
    '@zukhruf/mutex/postgres',
    new Set<Export>([
      'PostgresStore',
      'PostgresSession',
      'PostgresStoreOptions',
    ]),
  ],
  [
    '@zukhruf/mutex/sqlserver',
    new Set<Export>([
      'SqlServerStore',
      'SqlServerSession',
      'SqlServerStoreOptions',
    ]),
  ],
]);

type Database = 'PostgresDatabase' | 'SqlServerDatabase';

/** A name the new code needs, by the module that exports it. */
type Needed = Store | Database | 'NodePostgresQueryable';

const exportingModule: Readonly<Record<Needed, string>> = {
  PostgresStore: '@zukhruf/mutex/postgres',
  SqlServerStore: '@zukhruf/mutex/sqlserver',
  PostgresDatabase: '@zukhruf/database/postgres',
  SqlServerDatabase: '@zukhruf/database/sqlserver',
  NodePostgresQueryable: '@zukhruf/sql/pg',
};

/**
 * What each store's open took and its constructor takes now: the database
 * class, the schema that open took when it was given none, the objects the
 * store provisions, the options the constructor keeps, and the connect that
 * this can prove.
 */
const stores: Readonly<
  Record<
    Store,
    {
      readonly database: Database;
      readonly schema: string;
      readonly objects: string;
      readonly kept: readonly string[];
      readonly connect: string;
      readonly source: string;
    }
  >
> = {
  PostgresStore: {
    database: 'PostgresDatabase',
    schema: 'public',
    objects: 'sequence',
    kept: ['heartbeatInterval', 'clock'],
    connect: '() => <pool>.connect()',
    source: clocked('<its pool>'),
  },
  SqlServerStore: {
    database: 'SqlServerDatabase',
    schema: 'dbo',
    objects: 'lease table and sequence',
    kept: ['heartbeatInterval', 'leaseDuration', 'clock'],
    connect:
      'async () => ({ query: async (text, parameters) => [...(await <source>.query(text, parameters))], on: () => undefined, close: () => undefined })',
    source: '<its SqlServerQueryable>',
  },
};

/** The step by hand for a use of a type that @zukhruf/mutex no longer has. */
const removedSteps: Readonly<Record<Removed, string>> = {
  PostgresSession: `pass new PostgresStore a PostgresDatabase of '${exportingModule.PostgresDatabase}' over a PostgresDataSource (NodePostgresQueryable of '${exportingModule.NodePostgresQueryable}' over a pg pool), which lends the session of each key`,
  PostgresStoreOptions:
    'type the options as ConstructorParameters<typeof PostgresStore>[1]',
  SqlServerSession: `pass new SqlServerStore a SqlServerDatabase of '${exportingModule.SqlServerDatabase}' over the SqlServerQueryable that the session wrapped`,
  SqlServerStoreOptions:
    'type the options as ConstructorParameters<typeof SqlServerStore>[1]',
};

/**
 * @zukhruf/mutex's PostgresStore and SqlServerStore take a PostgresDatabase or
 * a SqlServerDatabase of @zukhruf/database that the host built once, and
 * provision their objects at their first acquire, tryAcquire or isHeld; their
 * static install and open, and the session and options types, go (mutex ADRs
 * 0048 to 0052, #9184). In each TypeScript file of the repo: a statement of
 * install goes; an open that is awaited, returned from an async function or
 * put in an awaited Promise.all, whose connect is () => P.connect() or the
 * adapter of the store page over a SqlServerQueryable D, becomes new
 * PostgresStore(new PostgresDatabase(new NodePostgresQueryable(P), { schema
 * })) or new SqlServerStore(new SqlServerDatabase(D, { schema })), with
 * schema 'public' or 'dbo' when it named none and the options the
 * constructor takes; the imports follow, and the nearest package.json that
 * declares @zukhruf/mutex gets @zukhruf/database, and @zukhruf/sql for
 * NodePostgresQueryable, at that range. A use this cannot rewrite for sure
 * stays, and is a next step with its file, its line and the step to take by hand;
 * so are an open in a function that another call takes (a lazy wrapper) and
 * two databases over one source and schema. Each change is a next step.
 */
export default async function moveMutexDatabaseStoresToDatabase(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return rewriteTypeScript(tree, {
    name,
    reads: mutexExports.keys(),
    imports: exportingModule,
    removed: mutexExports,
    dependencies: {
      rangeOf: ['@zukhruf/mutex'],
      onto: '@zukhruf/database',
      alongside: ['@zukhruf/sql'],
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
  /** The names the file imports SchemaDriftError of @zukhruf/schema-drift under. */
  readonly #driftErrors: ReadonlySet<string>;
  /** Each database the rewrites build, by its class, source and schema, to the sites. */
  readonly #databases = new Map<
    string,
    { readonly database: Database; readonly sites: ts.Node[] }
  >();

  constructor(file: FileRewrite<Needed>) {
    this.#file = file;
    this.#bindings = importBindings(file.source, mutexExports);
    this.#driftErrors = new Set(
      importBindings(
        file.source,
        new Map([['@zukhruf/schema-drift', new Set(['SchemaDriftError'])]]),
      ).keys(),
    );
  }

  visit = (node: ts.Node): void => {
    if (this.#file.handled.has(node)) return;
    if (ts.isImportDeclaration(node)) {
      this.#namespaceImport(node);
      return;
    }
    if (ts.isExportDeclaration(node)) {
      this.#reExport(node);
      return;
    }
    if (ts.isCallExpression(node)) this.#dynamicImport(node);
    if (ts.isExpressionStatement(node) && this.#dropInstall(node)) return;
    if (ts.isCallExpression(node) && this.#storeCall(node)) return;
    if (ts.isPropertyAccessExpression(node) && this.#storeMember(node)) return;
    if (ts.isIdentifier(node)) this.#removedUse(node);
    ts.forEachChild(node, this.visit);
  };

  /** Logs each database that the file now builds more than once. */
  finish(): void {
    if (this.#databases.size === 0) return;
    const existing = new Map<string, number>();
    const count = (node: ts.Node): void => {
      if (ts.isNewExpression(node)) {
        const key = this.#existingDatabase(node);
        if (key !== undefined) existing.set(key, (existing.get(key) ?? 0) + 1);
      }
      ts.forEachChild(node, count);
    };
    count(this.#file.source);
    for (const [key, { database, sites }] of this.#databases) {
      const total = sites.length + (existing.get(key) ?? 0);
      if (total < 2) continue;
      for (const site of sites)
        this.#file.nextStep(
          site,
          `builds a ${key}, which this file does ${total} times; one source and schema take one ${database}, which provisions once, so build it once and pass that one to each store by hand.`,
        );
    }
  }

  /** `await <store>.install(…);` alone in a block: the statement goes. */
  #dropInstall(statement: ts.ExpressionStatement): boolean {
    const call = statementCall(statement);
    if (call?.method !== 'install') return false;
    const store = this.#store(call.receiver);
    if (store === undefined) return false;
    const expression = ts.isAwaitExpression(statement.expression)
      ? statement.expression.expression
      : statement.expression;
    if (!ts.isCallExpression(expression)) return false;
    const { objects } = stores[store];
    if (!expression.arguments.every(effectFree)) {
      this.#file.byHand(
        expression,
        `${store}.install(…) takes an argument that runs a call or an await`,
        `delete the install, since new ${store} provisions its ${objects} at its first acquire, tryAcquire or isHeld, and keep what the argument does`,
      );
      for (const argument of expression.arguments) this.visit(argument);
      return true;
    }
    if (!this.#file.deleteStatement(statement)) {
      this.#file.byHand(
        expression,
        `${store}.install(…) is the body of an if, a loop or a label`,
        `delete it, since new ${store} provisions its ${objects} at its first acquire, tryAcquire or isHeld`,
      );
      return true;
    }
    this.#file.nextStep(
      statement,
      `drops ${store}.install(…): new ${store} provisions its ${objects} at its first acquire, tryAcquire or isHeld`,
    );
    return true;
  }

  /** A call of install or open of a store. */
  #storeCall(call: ts.CallExpression): boolean {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee)) return false;
    const store = this.#store(callee.expression);
    if (store === undefined) return false;
    const method = callee.name.text;
    if (method === 'open') {
      this.#open(call, store);
      return true;
    }
    if (method !== 'install') return false;
    this.#file.byHand(
      call,
      `${store}.install(…) is not a statement of its own`,
      `delete the call, since new ${store} provisions its ${stores[store].objects} at its first acquire, tryAcquire or isHeld`,
    );
    for (const argument of call.arguments) this.visit(argument);
    return true;
  }

  /** `<store>.install` or `<store>.open` read but not called. */
  #storeMember(node: ts.PropertyAccessExpression): boolean {
    const method = node.name.text;
    if (method !== 'install' && method !== 'open') return false;
    const store = this.#store(node.expression);
    if (store === undefined) return false;
    this.#file.byHand(
      node,
      `reads ${store}.${method}, which @zukhruf/mutex no longer has`,
      method === 'install'
        ? `drop it, since new ${store} provisions its ${stores[store].objects} at its first acquire, tryAcquire or isHeld`
        : `build new ${store}(new ${stores[store].database}(${stores[store].source}, { schema }), { … }) in its place`,
    );
    return true;
  }

  #open(call: ts.CallExpression, store: Store): void {
    const { database, schema: fallback, kept, connect: form } = stores[store];
    const step = `build new ${store}(new ${database}(${stores[store].source}, { schema: <its schema, '${fallback}' if it named none> }), { ${kept.join(', ')} }) of '${exportingModule[store]}' and '${exportingModule[database]}'`;
    const visitArguments = (): void => {
      for (const argument of call.arguments) this.visit(argument);
    };
    const options =
      call.arguments.length === 1 ? members(call.arguments[0]) : undefined;
    const known = new Set(['connect', 'schema', 'signal', ...kept]);
    const connect = initializer(options?.get('connect'));
    if (
      options === undefined ||
      connect === undefined ||
      !options.has('heartbeatInterval') ||
      !options.has('clock') ||
      options.keys().some((key) => !known.has(key))
    ) {
      this.#file.byHand(
        call,
        `${store}.open(…) takes options other than { connect, schema, ${kept.join(', ')} }`,
        step,
      );
      visitArguments();
      return;
    }
    if (options.has('signal')) {
      this.#file.byHand(
        call,
        `${store}.open(…) passes a signal, which new ${store} does not take, since its constructor runs no query`,
        `${step}, and pass the signal to each acquire`,
      );
      visitArguments();
      return;
    }
    if (this.#catchesDrift(call)) {
      this.#file.byHand(
        call,
        `${store}.open(…) is in a try whose catch reads SchemaDriftError, which the first acquire, tryAcquire or isHeld throws now, and only on a database built with migrate: false`,
        `${step}, with migrate: false in the options of the ${database} when the read must not make the ${stores[store].objects}, and put the first verb in the try`,
      );
      visitArguments();
      return;
    }
    const source =
      store === 'PostgresStore' ? pooled(connect) : adapted(connect);
    if (source === undefined) {
      this.#file.byHand(
        call,
        `${store}.open(…) connects with another form than ${form}`,
        step,
      );
      visitArguments();
      return;
    }
    const target = settled(call);
    if (target === undefined) {
      this.#file.byHand(
        call,
        `${store}.open(…) is not awaited, returned from an async function or put in an awaited Promise.all`,
        `${step} where its promise is awaited`,
      );
      visitArguments();
      return;
    }
    const imports = this.#file.imports;
    const sourceText = this.#file.text(source);
    const built =
      store === 'PostgresStore'
        ? `new ${imports.value('NodePostgresQueryable')}(${sourceText})`
        : sourceText;
    const shownSource =
      store === 'PostgresStore'
        ? `new NodePostgresQueryable(${sourceText})`
        : sourceText;
    const schema = options.get('schema');
    let shownSchema = `schema: '${fallback}'`;
    if (schema !== undefined && ts.isShorthandPropertyAssignment(schema)) {
      shownSchema = 'schema';
    } else if (schema !== undefined) {
      shownSchema = `schema: ${this.#file.text(schema.initializer)}`;
    }
    const rest = options
      .entries()
      .filter(([key]) => kept.includes(key))
      .map(([, member]) => this.#memberText(member))
      .toArray();
    this.#file.replace(
      target,
      `new ${imports.value(store)}(new ${imports.value(database)}(${built}, { ${schema === undefined ? shownSchema : this.#memberText(schema)} }), { ${rest.join(', ')} })`,
    );
    this.#file.nextStep(
      call,
      `${target === call ? '' : 'await '}${store}.open({ connect: ${store === 'PostgresStore' ? `() => ${sourceText}.connect()` : `<the adapter over ${sourceText}>`}, … }) becomes new ${store}(new ${database}(${shownSource}, { ${shownSchema} }), { … })`,
    );
    const schemaText =
      schema === undefined
        ? `'${fallback}'`
        : this.#file.text(initializer(schema));
    const key = `${database} over ${store === 'PostgresStore' ? clocked(sourceText) : sourceText} in schema ${schemaText}`;
    const sites = this.#databases.get(key)?.sites ?? [];
    this.#databases.set(key, { database, sites: [...sites, call] });
    const lazy = enclosingFunction(call);
    const wrapper = lazy?.parent;
    if (
      lazy !== undefined &&
      wrapper !== undefined &&
      ts.isCallExpression(wrapper) &&
      wrapper.arguments.some((argument) => argument === lazy)
    )
      this.#file.nextStep(
        call,
        `opened ${store} in the function that ${this.#file.text(wrapper.expression)}(…) takes, to open it lazily; new ${store} runs no query, so when that function is there only for the store, build the store where it is used and delete the wrapper by hand.`,
      );
  }

  /** Whether a try around the call, in its function, catches SchemaDriftError. */
  #catchesDrift(call: ts.CallExpression): boolean {
    if (this.#driftErrors.size === 0) return false;
    for (
      let node: ts.Node = call;
      !ts.isSourceFile(node) && !ts.isFunctionLike(node);
      node = node.parent
    ) {
      const parent = node.parent;
      if (
        ts.isTryStatement(parent) &&
        parent.tryBlock === node &&
        parent.catchClause !== undefined &&
        this.#mentions(parent.catchClause.block, this.#driftErrors)
      )
        return true;
    }
    return false;
  }

  #mentions(node: ts.Node, names: ReadonlySet<string>): boolean {
    if (ts.isIdentifier(node) && names.has(node.text)) return true;
    return (
      ts.forEachChild(
        node,
        (child) => this.#mentions(child, names) || undefined,
      ) ?? false
    );
  }

  /**
   * The key of a database the file built already, `new PostgresDatabase(new
   * NodePostgresQueryable(P), { schema })` or `new SqlServerDatabase(D, {
   * schema })`, under the names the file gives them.
   */
  #existingDatabase(node: ts.NewExpression): string | undefined {
    const [source, options] = node.arguments ?? [];
    const schema = initializer(members(options)?.get('schema'));
    if (source === undefined || schema === undefined) return undefined;
    const imports = this.#file.imports;
    const constructed = this.#file.text(node.expression);
    const schemaText = this.#file.text(schema);
    if (constructed === imports.local('SqlServerDatabase'))
      return `SqlServerDatabase over ${this.#file.text(source)} in schema ${schemaText}`;
    if (
      constructed !== imports.local('PostgresDatabase') ||
      !ts.isNewExpression(source) ||
      this.#file.text(source.expression) !==
        imports.local('NodePostgresQueryable') ||
      source.arguments?.length !== 1
    )
      return undefined;
    const [pool] = source.arguments;
    return pool === undefined
      ? undefined
      : `PostgresDatabase over ${clocked(this.#file.text(pool))} in schema ${schemaText}`;
  }

  /** A member with the comments before it. */
  #memberText(member: Member): string {
    const { source } = this.#file;
    const comments = ts.getLeadingCommentRanges(
      source.text,
      member.getFullStart(),
    );
    const start = comments?.[0]?.pos ?? member.getStart(source);
    return source.text.slice(start, member.getEnd());
  }

  /** A use of a removed type that no rewrite above took. */
  #removedUse(node: ts.Identifier): void {
    const exported = this.#bindings.get(node.text);
    if (exported === undefined || !isRemoved(exported)) return;
    const parent = node.parent;
    if (
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node) ||
      ts.isImportSpecifier(parent) ||
      ts.isImportClause(parent)
    )
      return;
    this.#file.nextStep(
      node,
      `uses ${exported}, which @zukhruf/mutex no longer exports, so it stays; ${removedSteps[exported]} by hand.`,
    );
  }

  /** `export { <removed> } from '<mutex module>'`. */
  #reExport(node: ts.ExportDeclaration): void {
    const module = loadedModule(node);
    if (module === undefined) return;
    const exported = mutexExports.get(module);
    const clause = node.exportClause;
    if (exported === undefined || clause === undefined) return;
    if (!ts.isNamedExports(clause)) return;
    for (const element of clause.elements) {
      const imported = (element.propertyName ?? element.name).text;
      const removed = exported.values().find((each) => each === imported);
      if (removed === undefined || !isRemoved(removed)) continue;
      this.#file.nextStep(
        element,
        `re-exports ${removed} of '${module}', which it no longer exports, so it stays; drop it and ${removedSteps[removed]} in the files that import it by hand.`,
      );
    }
  }

  /** `import('<mutex module>')` reads a store this cannot follow. */
  #dynamicImport(node: ts.CallExpression): void {
    const module = loadedModule(node);
    if (module === undefined || !mutexExports.has(module)) return;
    this.#file.nextStep(
      node,
      `loads '${module}' with import(), whose install, open and session types this cannot follow, so it stays; move each use to the constructor of the store by hand.`,
    );
  }

  /** `import * as m from '<mutex module>'` reads a store this cannot follow. */
  #namespaceImport(node: ts.ImportDeclaration): void {
    const module = moduleName(node);
    const bindings = node.importClause?.namedBindings;
    if (
      module === undefined ||
      !mutexExports.has(module) ||
      bindings === undefined ||
      !ts.isNamespaceImport(bindings)
    )
      return;
    this.#file.nextStep(
      node,
      `imports '${module}' as a namespace, whose install, open and session types this cannot follow, so it stays; move each use to the constructor of the store by hand.`,
    );
  }

  /** The store that an identifier of the file names through its import. */
  #store(node: ts.Expression): Store | undefined {
    if (!ts.isIdentifier(node)) return undefined;
    const exported = this.#bindings.get(node.text);
    return exported === 'PostgresStore' || exported === 'SqlServerStore'
      ? exported
      : undefined;
  }
}

/**
 * The data source over a pool that a next step tells a person to build, with
 * the clock that add-clock-to-node-postgres-queryable adds to the code later.
 */
function clocked(pool: string): string {
  return `new NodePostgresQueryable(${pool}, <its clock>)`;
}

function isRemoved(exported: Export): exported is Removed {
  return Object.hasOwn(removedSteps, exported);
}

/**
 * An argument whose evaluation runs no code of the host: a name, a chain of
 * property reads, a literal, a new of one, or an object literal of those.
 */
function effectFree(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node)) return effectFree(node.expression);
  if (
    isStableRead(node) ||
    ts.isLiteralExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  )
    return true;
  if (ts.isNewExpression(node))
    return (
      isStableRead(node.expression) && (node.arguments ?? []).every(effectFree)
    );
  const found = members(node);
  return (
    found?.values().every((member) => effectFree(initializer(member))) === true
  );
}

/**
 * A name, `this`, or a chain of property reads from one: the same value each
 * time it is read.
 */
function isStableRead(node: ts.Expression): boolean {
  let base = node;
  while (ts.isPropertyAccessExpression(base)) base = base.expression;
  return ts.isIdentifier(base) || base.kind === ts.SyntaxKind.ThisKeyword;
}

/** The pool P of `() => P.connect()`, or of its async form. */
function pooled(connect: ts.Expression): ts.Expression | undefined {
  if (
    !ts.isArrowFunction(connect) ||
    connect.parameters.length > 0 ||
    !onlyAsync(connect)
  )
    return undefined;
  const body = unwrap(connect.body);
  if (
    !ts.isCallExpression(body) ||
    body.arguments.length > 0 ||
    !ts.isPropertyAccessExpression(body.expression) ||
    body.expression.name.text !== 'connect' ||
    !isStableRead(body.expression.expression)
  )
    return undefined;
  return body.expression.expression;
}

/**
 * The SqlServerQueryable D of the adapter of the store page: `async () => ({
 * query: async (text, parameters) => [...(await D.query(text, parameters))],
 * on: () => undefined, close: () => undefined })`.
 */
function adapted(connect: ts.Expression): ts.Expression | undefined {
  if (
    !ts.isArrowFunction(connect) ||
    connect.parameters.length > 0 ||
    !isAsync(connect)
  )
    return undefined;
  const body = unwrap(connect.body);
  const session = ts.isObjectLiteralExpression(body)
    ? members(body)
    : undefined;
  if (
    session?.size !== 3 ||
    !noop(initializer(session.get('on'))) ||
    !noop(initializer(session.get('close')))
  )
    return undefined;
  const query = initializer(session.get('query'));
  if (
    query === undefined ||
    !ts.isArrowFunction(query) ||
    !isAsync(query) ||
    query.parameters.length !== 2
  )
    return undefined;
  const names = query.parameters.map((parameter) =>
    ts.isIdentifier(parameter.name) &&
    parameter.dotDotDotToken === undefined &&
    parameter.initializer === undefined
      ? parameter.name.text
      : undefined,
  );
  const rows = unwrap(query.body);
  if (!ts.isArrayLiteralExpression(rows) || rows.elements.length !== 1)
    return undefined;
  const [spread] = rows.elements;
  if (spread === undefined || !ts.isSpreadElement(spread)) return undefined;
  const awaited = unwrap(spread.expression);
  if (!ts.isAwaitExpression(awaited)) return undefined;
  const sent = unwrap(awaited.expression);
  if (
    !ts.isCallExpression(sent) ||
    !ts.isPropertyAccessExpression(sent.expression) ||
    sent.expression.name.text !== 'query' ||
    !isStableRead(sent.expression.expression) ||
    sent.arguments.length !== 2 ||
    sent.arguments.some(
      (argument, index) =>
        !ts.isIdentifier(argument) || argument.text !== names[index],
    )
  )
    return undefined;
  return sent.expression.expression;
}

/** `() => undefined`, `() => void 0` or `() => {}`: a function that does nothing. */
function noop(node: ts.Expression | undefined): boolean {
  if (node === undefined || !ts.isArrowFunction(node) || isAsync(node))
    return false;
  const body = node.body;
  if (ts.isBlock(body)) return body.statements.length === 0;
  const value = unwrap(body);
  return (
    (ts.isIdentifier(value) && value.text === 'undefined') ||
    (ts.isVoidExpression(value) && ts.isNumericLiteral(value.expression))
  );
}

/**
 * The node whose value the store takes where open stood, with no promise
 * between: `await open(…)`, open(…) returned from an async function, or
 * open(…) in the array of an awaited Promise.all.
 */
function settled(call: ts.CallExpression): ts.Expression | undefined {
  const parent = outer(call);
  if (ts.isAwaitExpression(parent)) return parent;
  if (returnedFromAsync(call)) return call;
  if (!ts.isArrayLiteralExpression(parent)) return undefined;
  const all = parent.parent;
  if (
    !ts.isCallExpression(all) ||
    all.arguments[0] !== parent ||
    !ts.isPropertyAccessExpression(all.expression) ||
    !ts.isIdentifier(all.expression.expression) ||
    all.expression.expression.text !== 'Promise' ||
    all.expression.name.text !== 'all'
  )
    return undefined;
  return ts.isAwaitExpression(outer(all)) || returnedFromAsync(all)
    ? call
    : undefined;
}

/** Whether `return node` or `async () => node` makes it the value of an async function. */
function returnedFromAsync(node: ts.Expression): boolean {
  const parent = outer(node);
  const returned =
    ts.isReturnStatement(parent) ||
    (ts.isArrowFunction(parent) && unwrap(parent.body) === node);
  const fn = enclosingFunction(node);
  return returned && fn !== undefined && isAsync(fn);
}

/** The nearest function around a node. */
function enclosingFunction(
  node: ts.Node,
): ts.FunctionLikeDeclaration | undefined {
  for (let each = node.parent; !ts.isSourceFile(each); each = each.parent)
    if (ts.isFunctionLike(each))
      return ts.isFunctionDeclaration(each) ||
        ts.isFunctionExpression(each) ||
        ts.isArrowFunction(each) ||
        ts.isMethodDeclaration(each) ||
        ts.isAccessor(each) ||
        ts.isConstructorDeclaration(each)
        ? each
        : undefined;
  return undefined;
}

function isAsync(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
    )
  );
}

/** No modifier but async. */
function onlyAsync(node: ts.ArrowFunction): boolean {
  return (node.modifiers ?? []).every(
    (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
  );
}

/** The first parent that is not a parenthesis. */
function outer(node: ts.Node): ts.Node {
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
  return parent;
}

function unwrap(node: ts.Node): ts.Node {
  let each = node;
  while (ts.isParenthesizedExpression(each)) each = each.expression;
  return each;
}
