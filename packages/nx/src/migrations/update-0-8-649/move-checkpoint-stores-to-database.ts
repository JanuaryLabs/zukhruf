import { ChangeType, type Tree } from '@nx/devkit';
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

const name = 'move-checkpoint-stores-to-database';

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

/** A name the new code needs, by the module that exports it. */
type Needed = 'CheckpointStore' | 'Write' | Database | 'open';

const moduleOf: Readonly<Record<Needed, string>> = {
  CheckpointStore: checkpoint,
  Write: checkpoint,
  SqliteDatabase: '@zukhruf/database/sqlite',
  PostgresDatabase: '@zukhruf/database/postgres',
  SqlServerDatabase: '@zukhruf/database/sqlserver',
  open: sqliteOpen,
};

/**
 * @zukhruf/checkpoint keeps checkpoints in one CheckpointStore over a
 * Database of @zukhruf/database, which the store provisions at its first
 * operation, and types a store, a consumer group and a partition by the name
 * of its engine (checkpoint ADRs 0018 to 0022). In each TypeScript file of the
 * repo: a statement that applies or checks the declaration of a store goes,
 * and a spread of its statements in a host's declaration goes and is a next step;
 * new SqliteCheckpointStore, an awaited PostgresCheckpointStore.open or
 * SqlServerCheckpointStore.open, and new MemoryCheckpointStore() become a
 * CheckpointStore over a SqliteDatabase, a PostgresDatabase or a
 * SqlServerDatabase, the one of MemoryCheckpointStore over open(':memory:')
 * of @zukhruf/sqlite-open, which zukhruf/no-raw-database-sync of
 * @zukhruf/eslint asks for; a write type as the engine of ConsumerGroup,
 * PartitionContext or CheckpointStore becomes the engine's name, and in any
 * other type Write of that engine; a store's class as a type becomes
 * CheckpointStore of its engine; the imports follow, each under the name
 * ImportAdder gives it (an alias, a next step, when the file binds that name
 * otherwise), and the nearest
 * package.json that declares @zukhruf/checkpoint gets @zukhruf/database, and
 * @zukhruf/sqlite-open when the file opens one, at that range. A use this cannot rewrite for sure stays, and is a next step with its
 * file, its line and the step to take by hand. Each change is a next step.
 */
export default async function moveCheckpointToDatabase(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return rewriteTypeScript(tree, {
    name,
    reads: [checkpoint],
    imports: moduleOf,
    removed: new Map(
      exportsOf
        .entries()
        .map(([module, exported]) => [
          module,
          new Set(exported.values().filter(isGone)),
        ]),
    ),
    dependencies: {
      rangeOf: [checkpoint],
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
  /** The one engine whose store or write the file imports, if only one. */
  readonly #engine: Engine | undefined;
  readonly #importsGone: boolean;
  readonly #wraps: SqliteDatabaseWraps<Needed>;

  constructor(file: FileRewrite<Needed>) {
    this.#file = file;
    this.#bindings = importBindings(file.source, exportsOf);
    this.#wraps = new SqliteDatabaseWraps(file);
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
    if (this.#file.handled.has(node)) return;
    if (ts.isImportDeclaration(node)) {
      this.#namespaceImport(node);
      return;
    }
    const loaded = loadedModule(node);
    if (loaded !== undefined && goneModules.has(loaded)) {
      this.#file.nextStep(
        node,
        `names '${loaded}', a subpath that @zukhruf/checkpoint no longer has, so it stays; import CheckpointStore from '${checkpoint}' and build it over a Database of @zukhruf/database by hand.`,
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
      start = spread.getStart(this.#file.source);
      end = next.getStart(this.#file.source);
    } else if (previous !== undefined) {
      start = previous.getEnd();
      end = spread.getEnd();
    } else {
      start = elements.pos;
      end = array.getEnd() - 1;
    }
    this.#file.changes.push({
      type: ChangeType.Delete,
      start,
      length: end - start,
    });
    this.#file.nextStep(
      spread,
      `drops ...${declaration}.statements: CheckpointStore provisions its own tables at its first operation`,
    );
    this.#file.nextStep(
      spread,
      `the declaration that held ...${declaration}.statements no longer declares the checkpoint tables, and an apply with rows 'keep' refuses to drop them while they hold rows; apply it once with rows: 'replace' by hand, which drops the two tables and their checkpoints, so the store makes its own at its first operation and each partition starts with no checkpoint.`,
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
      `uses ${declaration}, which is gone since CheckpointStore provisions its own tables at its first operation, so it stays; delete this use by hand.`,
    );
    if (ts.isCallExpression(node))
      for (const argument of node.arguments) this.visit(argument);
    return true;
  }

  /**
   * `SqliteCheckpointStore.declaration`, `PostgresCheckpointStore.declaration(…)`
   * or `SqlServerCheckpointStore.declaration(…)`, as the text a next step names.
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
        this.#file.byHand(
          node,
          'new SqliteCheckpointStore(…) takes options other than { database }',
          `build new CheckpointStore(new SqliteDatabase(<its DatabaseSync>)) of '${checkpoint}' and '${moduleOf.SqliteDatabase}'`,
        );
        return false;
      }
      this.#file.replace(
        node,
        `new ${this.#file.imports.value('CheckpointStore')}(new ${this.#file.imports.value('SqliteDatabase')}(${this.#file.text(database)}))`,
      );
      this.#wraps.add(database, node);
      this.#file.nextStep(
        node,
        'new SqliteCheckpointStore({ database }) becomes new CheckpointStore(new SqliteDatabase(database))',
      );
      return true;
    }
    if (constructed === 'MemoryCheckpointStore') {
      if (args.length > 0) {
        this.#file.byHand(
          node,
          'new MemoryCheckpointStore(…) takes arguments',
          `build new CheckpointStore(new SqliteDatabase(open(':memory:'))) of '${checkpoint}', '${moduleOf.SqliteDatabase}' and '${sqliteOpen}'`,
        );
        return false;
      }
      this.#file.replace(
        node,
        `new ${this.#file.imports.value('CheckpointStore')}(new ${this.#file.imports.value('SqliteDatabase')}(${this.#file.imports.value('open')}(':memory:')))`,
      );
      this.#file.nextStep(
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
      this.#file.byHand(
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
      this.#file.byHand(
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
      schemaText = `schema: ${this.#file.text(schema.initializer)}`;
    }
    this.#file.replace(
      node,
      `new ${this.#file.imports.value('CheckpointStore')}(new ${this.#file.imports.value(database)}(${this.#file.text(queryable)}, { ${schemaText} }))`,
    );
    this.#file.nextStep(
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
      this.#file.byHand(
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
      this.#file.nextStep(
        write,
        'passes a write, which gets the database of its store now (a SqliteDatabase, PostgresDatabase or SqlServerDatabase), so it stays; in its body, read the DatabaseSync from .connection or the queryable from .queryable by hand.',
      );
      return;
    }
    const { database, argument, member } = engines[this.#engine];
    this.#file.nextStep(
      write,
      `passes a write, which gets a ${database} now, no longer a ${argument}, so it stays; in its body, read the ${argument} from .${member} by hand.`,
    );
  }

  /** `implements CheckpointStore`: the port is a class now, with no members. */
  #implementsStore(clause: ts.HeritageClause): void {
    if (clause.token !== ts.SyntaxKind.ImplementsKeyword) return;
    for (const type of clause.types) {
      if (this.#resolve(type.expression) !== 'CheckpointStore') continue;
      this.#file.handled.add(type);
      const owner = clause.parent;
      const named = owner.name === undefined ? 'a class' : owner.name.text;
      this.#file.nextStep(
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
      this.#file.replace(
        node,
        `${this.#file.imports.type('CheckpointStore')}<'${engine}'>`,
      );
      this.#file.nextStep(
        node,
        `the type ${exported} becomes CheckpointStore<'${engine}'>`,
      );
      return true;
    }
    if (isWrite(exported)) {
      const engine = engineOf[exported];
      const { database, argument, member } = engines[engine];
      this.#file.replace(
        node,
        `${this.#file.imports.type('Write')}<'${engine}'>`,
      );
      this.#file.nextStep(node, `${exported} becomes Write<'${engine}'>`);
      this.#file.nextStep(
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
    this.#file.handled.add(argument);
    this.#engineArgument(generic, argument);
  }

  #engineArgument(generic: Generic, argument: ts.TypeNode): void {
    if (argument.kind === ts.SyntaxKind.NeverKeyword) {
      this.#file.replace(argument, "'sqlite'");
      this.#file.nextStep(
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
        this.#file.replace(argument, `'${engine}'`);
        this.#file.nextStep(
          argument,
          `${shape(generic, exported)} becomes ${shape(generic, `'${engine}'`)}`,
        );
        return;
      }
      const parameter = typeParameter(argument.typeName);
      if (parameter === undefined || namesEngine(parameter, this.#file.source))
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
    this.#file.nextStep(
      argument,
      `${shape(generic, this.#file.text(argument))} names no engine, so it stays; a store is invariant in its engine: name it, as ${example}, or take a type parameter E extends Engine of '${checkpoint}' and write ${shape(generic, 'E')} by hand.`,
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
    this.#file.nextStep(
      node,
      `uses ${gone}, which @zukhruf/checkpoint no longer exports, so it stays; ${step} by hand.`,
    );
  }

  /** `import * as m from '<gone subpath>'` reads a store this cannot follow. */
  #namespaceImport(node: ts.ImportDeclaration): void {
    const bindings = node.importClause?.namedBindings;
    if (
      !goneModules.has(moduleName(node) ?? '') ||
      bindings === undefined ||
      !ts.isNamespaceImport(bindings)
    )
      return;
    this.#file.nextStep(
      node,
      `imports ${moduleName(node)} as a namespace, a subpath that @zukhruf/checkpoint no longer has, so it stays; import CheckpointStore from '${checkpoint}' and build it over a Database of @zukhruf/database by hand.`,
    );
  }

  /** The export that an identifier of the file names through its import. */
  #resolve(node: ts.Node): Export | undefined {
    return ts.isIdentifier(node) ? this.#bindings.get(node.text) : undefined;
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
