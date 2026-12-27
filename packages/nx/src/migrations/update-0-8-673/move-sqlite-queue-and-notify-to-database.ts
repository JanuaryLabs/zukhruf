import { type Tree, applyChangesToString } from '@nx/devkit';
import * as ts from 'typescript';

import {
  ExportRename,
  type Unfollowed,
} from '../typescript-rewrite/export-rename.ts';
import type { FileRewrite } from '../typescript-rewrite/file-rewrite.ts';
import { rewriteTypeScript } from '../typescript-rewrite/rewrite-typescript.ts';
import { SqliteDatabaseWraps } from '../typescript-rewrite/sqlite-database-wraps.ts';
import { StaySteps } from '../typescript-rewrite/stay-steps.ts';
import {
  importBindings,
  initializer,
  loadedModule,
  members,
  moduleName,
  statementCall,
} from '../typescript-rewrite/syntax.ts';
import { sourceFiles } from '../workspace.ts';

const name = 'move-sqlite-queue-and-notify-to-database';

const queue = '@zukhruf/sqlite-queue';
const notify = '@zukhruf/sqlite-notify';
const notifyThread = '@zukhruf/sqlite-notify/thread';
const sqliteOpen = '@zukhruf/sqlite-open';

type Store = 'SqliteJobQueue' | 'Notifications';

/** The option types of @zukhruf/sqlite-notify 0.8.70 that it no longer exports. */
type NotifyOptions =
  'NotificationsOptions' | 'FileOptions' | 'ConnectionOptions';

type Export =
  | Store
  | NotifyOptions
  | 'SqliteJobQueueOptions'
  | 'NotificationsThread'
  | 'open';

/** The modules this reads, and their exports that the new API changes. */
const exportsOf = new Map<string, ReadonlySet<Export>>([
  [queue, new Set<Export>(['SqliteJobQueue', 'SqliteJobQueueOptions'])],
  [
    notify,
    new Set<Export>([
      'Notifications',
      'NotificationsOptions',
      'FileOptions',
      'ConnectionOptions',
    ]),
  ],
  [notifyThread, new Set<Export>(['NotificationsThread'])],
  [sqliteOpen, new Set<Export>(['open'])],
]);

/** The imports that go when the rewritten file no longer reads them. */
const unusedImports = new Map<string, ReadonlySet<string>>([
  [queue, new Set(['SqliteJobQueue'])],
  [notify, new Set(['Notifications'])],
  [sqliteOpen, new Set(['open'])],
]);

/** A name the new code needs, by the module that exports it. */
type Needed = 'SqliteDatabase' | 'open' | 'WriteAheadLog';

const moduleOf: Readonly<Record<Needed, string>> = {
  SqliteDatabase: '@zukhruf/database/sqlite',
  open: sqliteOpen,
  WriteAheadLog: sqliteOpen,
};

const journal = "{ journal: new WriteAheadLog({ synchronous: 'full' }) }";

/** When each store makes its tables now that its install goes. */
const provisions: Readonly<Record<Store, string>> = {
  SqliteJobQueue: 'new SqliteJobQueue makes its tables at its first call',
  Notifications:
    'new Notifications makes its tables at its first listen or notify',
};

/** The step by hand for a use of an option type that @zukhruf/sqlite-notify no longer has. */
const notifyOptionSteps: Readonly<Record<NotifyOptions, string>> = {
  NotificationsOptions: `type the options as ConstructorParameters<typeof Notifications>[1], and pass new SqliteDatabase(<its connection>) of '${moduleOf.SqliteDatabase}' as the first argument`,
  ConnectionOptions: `type the options as ConstructorParameters<typeof Notifications>[1], and pass new SqliteDatabase(<its database>) of '${moduleOf.SqliteDatabase}' as the first argument`,
  FileOptions: `type the options of a thread as ConstructorParameters<typeof NotificationsThread>[0], and give a Notifications new SqliteDatabase(open(<its path>, ${journal})) of '${moduleOf.SqliteDatabase}' and '${sqliteOpen}'`,
};

/** The step by hand that moves a queue that opened its own file. */
function queuePathStep(path: string): string {
  return `open the file with const connection = open(${path}, ${journal}) of '${sqliteOpen}', run connection.exec('PRAGMA busy_timeout = 0'), build new SqliteJobQueue(new SqliteDatabase(connection), { … }) with SqliteDatabase of '${moduleOf.SqliteDatabase}', and close the connection after the queue stops`;
}

/**
 * @zukhruf/sqlite-queue's SqliteJobQueue and @zukhruf/sqlite-notify's
 * Notifications take a SqliteDatabase of @zukhruf/database that the host
 * built, and make their tables at their first call; their static install,
 * the path and database options, SqliteJobQueueSettings, NotificationsOptions,
 * FileOptions, ConnectionOptions and NotificationsThread.create go
 * (sqlite-queue ADRs 0012 to 0015, sqlite-notify ADRs 0015 to 0018). In each
 * TypeScript file of the repo: a statement of install goes, and so does a
 * block left with only the using X = open(…) that the install read; new
 * SqliteJobQueue({ database: E, … }) and new Notifications({ database: E, … })
 * take new SqliteDatabase(E) first and the rest of the options after it; new
 * Notifications({ path: P, … }) takes new SqliteDatabase(open(P, { journal:
 * new WriteAheadLog({ synchronous: 'full' }) })), and the close the host now
 * owes is a next step; NotificationsThread.create(O) becomes new
 * NotificationsThread(O); SqliteJobQueueSettings becomes
 * SqliteJobQueueOptions, in JavaScript files too, and a file that exports it
 * keeps the name of its export; the imports follow, and the nearest package.json
 * that declares @zukhruf/sqlite-queue or @zukhruf/sqlite-notify gets
 * @zukhruf/database, and @zukhruf/sqlite-open when the file opens one, at
 * that range. A use this cannot rewrite for sure stays, and is a next step with its
 * file, its line and the step to take by hand: a queue that opens its own
 * path among them. A run that changes a file returns a next step for the one-time DROP TABLE
 * zukhruf_notify_version that a file of 0.8.x needs. Each change is a next step.
 */
export default async function moveSqliteQueueAndNotifyToDatabase(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const files = renameSettings(tree);
  let changed = files.values().some(({ renamed }) => renamed);
  const { nextSteps } = await rewriteTypeScript(tree, {
    name,
    reads: [queue, notify],
    imports: moduleOf,
    removed: unusedImports,
    dependencies: {
      rangeOf: [queue, notify],
      onto: '@zukhruf/database',
      alongside: [sqliteOpen],
    },
    rewrite: (file) => {
      const before = files.get(file.path);
      file.nextSteps.push(...(before?.nextSteps ?? []));
      const rewrite = new Rewrite(file, before?.source ?? file.source);
      rewrite.visit(file.source);
      rewrite.finish();
      if (file.changes.length > 0) changed = true;
    },
  });
  if (changed)
    nextSteps.push(
      `${name}: a SQLite file that @zukhruf/sqlite-notify or @zukhruf/sqlite-queue 0.8.x made holds the table zukhruf_notify_version, which the notifications of this release refuse with SchemaDriftError (sqlite-notify ADR 0017): each listen or notify on it, and a queue's send to a notify queue, throws, and a queue's start with useListenNotify warns listen_notify_unavailable and polls; run DROP TABLE zukhruf_notify_version once on each such file, or delete the file, which loses the jobs that still wait in it, by hand.`,
    );
  const inJavaScript = files
    .entries()
    .flatMap(([path, file]) => (isJavaScript(path) ? file.nextSteps : []));
  return { nextSteps: [...inJavaScript, ...nextSteps] };
}

const oldSettings = 'SqliteJobQueueSettings';
const newSettings = 'SqliteJobQueueOptions';

/** One file that names the queue, after the rename of SqliteJobQueueSettings. */
interface RenamedFile {
  /** Its text before the rename, where each SqliteJobQueueOptions is the host's own. */
  readonly source: ts.SourceFile;
  readonly renamed: boolean;
  readonly nextSteps: readonly string[];
}

/**
 * Renames SqliteJobQueueSettings in each source file, by its path. It runs
 * before the other rewrites, since they replace a whole new
 * SqliteJobQueue(…), which can hold a use.
 */
function renameSettings(tree: Tree): Map<string, RenamedFile> {
  const names = new Map([[oldSettings, newSettings]]);
  const rename = new ExportRename({ module: queue, names });
  const stays = new StaySteps({ module: queue, names });
  const files = new Map<string, RenamedFile>();
  for (const path of sourceFiles(tree)) {
    if (path.split('/').includes('dist')) continue;
    const before = tree.read(path, 'utf8');
    if (!before?.includes(queue)) continue;
    const source = ts.createSourceFile(path, before, ts.ScriptTarget.Latest);
    const result = rename.in(source);
    const renamed = result.renamed.length > 0;
    if (renamed)
      tree.write(path, applyChangesToString(before, result.changes()));
    const steps = [
      ...result.renamed.flatMap((fact) => {
        const uses = 'uses' in fact ? fact.uses : [];
        const places =
          uses.length === 0 && 'specifier' in fact ? [fact.specifier] : uses;
        return places.map(({ start }) => ({
          start,
          message: `${oldSettings} becomes ${newSettings}`,
        }));
      }),
      ...result.unfollowed
        .filter((place) => !hasImportStep(source, place))
        .map((place) => {
          const { what, step } = stays.for(place);
          return {
            start: place.start,
            message: `${what}, so it stays; ${step} by hand.`,
          };
        }),
    ].toSorted((a, b) => a.start - b.start);
    files.set(path, {
      source,
      renamed,
      nextSteps: steps.map(
        ({ start, message }) =>
          `${name}: ${path}:${source.getLineAndCharacterOfPosition(start).line + 1} ${message}`,
      ),
    });
  }
  return files;
}

/** Whether a place passes on an import() of the queue, which the other rewrites name in a step of their own, in a TypeScript file alone. */
function hasImportStep(source: ts.SourceFile, place: Unfollowed): boolean {
  if (place.kind !== 'passed-on' || isJavaScript(source.fileName)) return false;
  const holdsImport = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) &&
      loadedModule(node) === queue &&
      place.start <= node.getStart(source) &&
      node.getEnd() <= place.end) ||
    (ts.forEachChild(node, (child) => holdsImport(child) || undefined) ??
      false);
  return holdsImport(source);
}

/** Whether rewriteTypeScript leaves out the file at `path`. */
function isJavaScript(path: string): boolean {
  return /\.[cm]?jsx?$/.test(path);
}

/** What becomes of a statement that calls install of a store. */
type Install =
  | {
      readonly kind: 'drop';
      readonly store: Store;
      readonly statement: ts.ExpressionStatement;
    }
  | {
      readonly kind: 'stays';
      readonly call: ts.CallExpression;
      readonly what: string;
      readonly step: string;
    };

/** The rewrites of one file, after the rename. */
class Rewrite {
  readonly #file: FileRewrite<Needed>;
  readonly #bindings: ReadonlyMap<string, Export>;
  readonly #wraps: SqliteDatabaseWraps<Needed>;

  /** `before` is the file before the rename, so that a SqliteJobQueueOptions that the rename wrote is no binding here. */
  constructor(file: FileRewrite<Needed>, before: ts.SourceFile) {
    this.#file = file;
    this.#bindings = importBindings(before, exportsOf);
    this.#wraps = new SqliteDatabaseWraps(file);
  }

  visit = (node: ts.Node): void => {
    if (this.#file.handled.has(node)) return;
    if (ts.isImportDeclaration(node)) {
      this.#namespaceImport(node);
      return;
    }
    if (ts.isExportDeclaration(node)) {
      this.#export(node);
      return;
    }
    if (ts.isCallExpression(node)) this.#dynamicImport(node);
    if (ts.isBlock(node) && this.#dropOpenBlock(node)) return;
    if (ts.isExpressionStatement(node) && this.#dropInstall(node)) return;
    if (ts.isAwaitExpression(node) && this.#awaitedCreate(node)) return;
    if (ts.isCallExpression(node) && this.#staticCall(node)) return;
    if (ts.isPropertyAccessExpression(node) && this.#staticRead(node)) return;
    if (ts.isNewExpression(node) && this.#newStore(node)) return;
    if (ts.isIdentifier(node)) this.#typeUse(node);
    ts.forEachChild(node, this.visit);
  };

  /** Logs each connection that this file now wraps in two SqliteDatabases. */
  finish(): void {
    this.#wraps.warnRewrapped();
  }

  /**
   * `{ using X = open(…); <install>; }`, a block of its own whose statements
   * besides the open are installs that go: the whole block goes.
   */
  #dropOpenBlock(block: ts.Block): boolean {
    const parent = block.parent;
    if (
      !ts.isBlock(parent) &&
      !ts.isSourceFile(parent) &&
      !ts.isModuleBlock(parent) &&
      !ts.isCaseOrDefaultClause(parent)
    )
      return false;
    let opening: string | undefined;
    const drops: Extract<Install, { kind: 'drop' }>[] = [];
    for (const statement of block.statements) {
      const opened =
        opening === undefined ? this.#usingOpen(statement) : undefined;
      if (opened !== undefined) {
        opening = opened;
        continue;
      }
      const install = ts.isExpressionStatement(statement)
        ? this.#install(statement)
        : undefined;
      if (install?.kind !== 'drop') return false;
      drops.push(install);
    }
    if (opening === undefined || drops.length === 0) return false;
    this.#file.deleteStatement(block);
    for (const { store, statement } of drops)
      this.#file.nextStep(
        statement,
        `drops ${store}.install(…): ${provisions[store]}`,
      );
    this.#file.nextStep(
      block,
      `drops the block of using ${opening} = open(…), which only the install read`,
    );
    return true;
  }

  /** The name X of `using X = open(…)` of @zukhruf/sqlite-open, with arguments that run no call. */
  #usingOpen(statement: ts.Statement): string | undefined {
    if (!ts.isVariableStatement(statement)) return undefined;
    const list = statement.declarationList;
    if ((list.flags & ts.NodeFlags.Using) === 0) return undefined;
    const [declaration, ...others] = list.declarations;
    if (
      declaration === undefined ||
      others.length > 0 ||
      !ts.isIdentifier(declaration.name) ||
      declaration.initializer === undefined
    )
      return undefined;
    const call = declaration.initializer;
    if (
      !ts.isCallExpression(call) ||
      !ts.isIdentifier(call.expression) ||
      this.#bindings.get(call.expression.text) !== 'open' ||
      !call.arguments.every(effectFree)
    )
      return undefined;
    return declaration.name.text;
  }

  /** `<store>.install(…);`: the statement goes. */
  #dropInstall(statement: ts.ExpressionStatement): boolean {
    const install = this.#install(statement);
    if (install === undefined) return false;
    if (install.kind === 'stays') {
      this.#file.byHand(install.call, install.what, install.step);
      for (const argument of install.call.arguments) this.visit(argument);
      return true;
    }
    const { store } = install;
    if (!this.#file.deleteStatement(statement)) {
      const call = statementCall(statement);
      this.#file.byHand(
        statement.expression,
        `${store}.install(…) is the body of an if, a loop or a label`,
        `delete it, since ${provisions[store]}`,
      );
      if (call !== undefined) this.#file.handled.add(call.receiver);
      return true;
    }
    this.#file.nextStep(
      statement,
      `drops ${store}.install(…): ${provisions[store]}`,
    );
    return true;
  }

  /** Whether a statement calls install of a store, and whether it can go. */
  #install(statement: ts.ExpressionStatement): Install | undefined {
    const called = statementCall(statement);
    if (called?.method !== 'install') return undefined;
    const store = this.#store(called.receiver);
    if (store === undefined) return undefined;
    const call = ts.isAwaitExpression(statement.expression)
      ? statement.expression.expression
      : statement.expression;
    if (!ts.isCallExpression(call)) return undefined;
    if (!call.arguments.every(effectFree))
      return {
        kind: 'stays',
        call,
        what: `${store}.install(…) takes an argument that runs a call or an await`,
        step: `delete the install, since ${provisions[store]}, and keep what the argument does`,
      };
    if (store === 'Notifications') return { kind: 'drop', store, statement };
    const rows = initializer(members(call.arguments[1])?.get('rows'));
    if (
      rows === undefined ||
      !ts.isStringLiteral(rows) ||
      rows.text !== 'keep'
    ) {
      const passed =
        rows !== undefined &&
        ts.isStringLiteral(rows) &&
        rows.text === 'replace'
          ? "rows: 'replace'"
          : "rows that this cannot read as 'keep'";
      return {
        kind: 'stays',
        call,
        what: `SqliteJobQueue.install(…) passes ${passed}, and the queue now keeps the rows of its tables`,
        step: `delete the install, since ${provisions.SqliteJobQueue}, and delete the queue's file where the jobs must go`,
      };
    }
    if (inTransaction(statement))
      return {
        kind: 'stays',
        call,
        what: "SqliteJobQueue.install(…) runs in a transaction of the host, which the queue's tables no longer join, since its first call makes them",
        step: `delete the install, and make the first call of the queue after the transaction ends`,
      };
    return { kind: 'drop', store, statement };
  }

  /** `await NotificationsThread.create(O)`. */
  #awaitedCreate(node: ts.AwaitExpression): boolean {
    const call = unwrap(node.expression);
    if (!ts.isCallExpression(call) || !this.#isCreate(call.expression))
      return false;
    this.#create(call, node);
    return true;
  }

  /** A call of install of a store, or of NotificationsThread.create, that no statement makes. */
  #staticCall(call: ts.CallExpression): boolean {
    const callee = call.expression;
    if (this.#isCreate(callee)) {
      this.#create(call, call);
      return true;
    }
    if (
      !ts.isPropertyAccessExpression(callee) ||
      callee.name.text !== 'install'
    )
      return false;
    const store = this.#store(callee.expression);
    if (store === undefined) return false;
    this.#file.byHand(
      call,
      `${store}.install(…) is not a statement of its own`,
      `delete the call, since ${provisions[store]}`,
    );
    for (const argument of call.arguments) this.visit(argument);
    return true;
  }

  /** `<store>.install` or `NotificationsThread.create` read but not called. */
  #staticRead(node: ts.PropertyAccessExpression): boolean {
    if (this.#isCreate(node)) {
      this.#file.byHand(
        node,
        `reads NotificationsThread.create, which @zukhruf/sqlite-notify no longer has`,
        'build new NotificationsThread(options) in its place',
      );
      return true;
    }
    if (node.name.text !== 'install') return false;
    const store = this.#store(node.expression);
    if (store === undefined) return false;
    this.#file.byHand(
      node,
      `reads ${store}.install, which ${store === 'SqliteJobQueue' ? queue : notify} no longer has`,
      `drop it, since ${provisions[store]}`,
    );
    return true;
  }

  /** `NotificationsThread.create(O)`, `target` the call or the await of it. */
  #create(call: ts.CallExpression, target: ts.Expression): void {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee)) return;
    const parent = outer(target);
    if (ts.isPropertyAccessExpression(parent)) {
      this.#file.byHand(
        call,
        `NotificationsThread.create(…) is read with .${parent.name.text}, and new NotificationsThread returns no promise`,
        `build new NotificationsThread(…), and move what .${parent.name.text} does to its first listen, unlisten or notify, which a failed spawn now rejects`,
      );
      for (const argument of call.arguments) this.visit(argument);
      return;
    }
    const options = call.arguments.map((argument) => this.#file.text(argument));
    this.#file.replace(
      target,
      `new ${this.#file.text(callee.expression)}(${options.join(', ')})`,
    );
    this.#file.nextStep(
      call,
      `${target === call ? '' : 'await '}NotificationsThread.create(…) becomes new NotificationsThread(…)`,
    );
    if (caught(target))
      this.#file.nextStep(
        call,
        'builds NotificationsThread in a try or a .catch, which a failed spawn no longer reaches, since the first listen, unlisten or notify now spawns the thread and rejects; move what the catch does to that call by hand.',
      );
  }

  /** `new SqliteJobQueue(…)` or `new Notifications(…)`. */
  #newStore(node: ts.NewExpression): boolean {
    const store = this.#store(node.expression);
    if (store === undefined) return false;
    const args = node.arguments ?? [];
    if (args.length > 1 || this.#isNewDatabase(args[0])) return false;
    const visitArguments = (): void => {
      for (const argument of args) this.visit(argument);
    };
    const [argument] = args;
    const literal =
      args.length === 1 && argument !== undefined
        ? unwrap(argument)
        : undefined;
    if (literal === undefined || !ts.isObjectLiteralExpression(literal)) {
      this.#notALiteral(node, store, literal);
      visitArguments();
      return true;
    }
    // A spread of the queue's options is a SqliteJobQueueOptions, which has
    // no path and no database, so it stays as it is (queue ADR 0015).
    const named =
      store === 'SqliteJobQueue'
        ? literal.properties.filter((member) => !ts.isSpreadAssignment(member))
        : literal.properties;
    const options = members(ts.factory.createObjectLiteralExpression(named));
    if (options === undefined) {
      this.#file.byHand(
        node,
        `new ${store}({ … }) has a spread, a method or a computed key, which this cannot read`,
        store === 'SqliteJobQueue'
          ? `build new SqliteJobQueue(new SqliteDatabase(<its database>), { … }) with SqliteDatabase of '${moduleOf.SqliteDatabase}', or ${queuePathStep('<its path>')} when it has a path`
          : `build new Notifications(new SqliteDatabase(<its database, or open(<its path>, ${journal})>), { … }) with SqliteDatabase of '${moduleOf.SqliteDatabase}'`,
      );
      visitArguments();
      return true;
    }
    const database = options.get('database');
    const path = options.get('path');
    if ((database === undefined) === (path === undefined)) {
      this.#file.byHand(
        node,
        `new ${store}({ … }) takes ${database === undefined ? 'neither a path nor a database' : 'both a path and a database'}`,
        `build new ${store}(new SqliteDatabase(<its connection>), { … }) with SqliteDatabase of '${moduleOf.SqliteDatabase}'`,
      );
      visitArguments();
      return true;
    }
    const rest = literal.properties
      .filter((member) => member !== database && member !== path)
      .map((member) => this.#memberText(member));
    const constructed = this.#file.text(node.expression);
    const imports = this.#file.imports;
    if (database !== undefined) {
      const connection = initializer(database);
      const connectionText = this.#file.text(connection);
      const after =
        store === 'SqliteJobQueue' && rest.length === 0
          ? ''
          : `, { ${rest.join(', ')} }`;
      this.#file.replace(
        node,
        `new ${constructed}(new ${imports.value('SqliteDatabase')}(${connectionText})${after})`,
      );
      this.#wraps.add(connection, node);
      this.#file.nextStep(
        node,
        `new ${store}({ database: ${connectionText}, … }) becomes new ${store}(new SqliteDatabase(${connectionText})${after === '' ? '' : ', { … }'})`,
      );
      return true;
    }
    if (path === undefined) return false;
    const pathText = this.#file.text(initializer(path));
    if (store === 'SqliteJobQueue') {
      this.#file.byHand(
        node,
        'new SqliteJobQueue({ path, … }) opens its own file, and the queue now takes the database of its host, which opens and closes the file',
        queuePathStep(pathText),
      );
      visitArguments();
      return true;
    }
    this.#file.replace(
      node,
      `new ${constructed}(new ${imports.value('SqliteDatabase')}(${imports.value('open')}(${pathText}, { journal: new ${imports.value('WriteAheadLog')}({ synchronous: 'full' }) })), { ${rest.join(', ')} })`,
    );
    this.#file.nextStep(
      node,
      `new Notifications({ path: ${pathText}, … }) becomes new Notifications(new SqliteDatabase(open(${pathText}, ${journal})), { … })`,
    );
    this.#file.nextStep(
      node,
      `opens ${pathText} for Notifications, which no longer closes the connection; keep the connection in a using declaration, or close it after the notifications are disposed, by hand.`,
    );
    return true;
  }

  /** A store built with an argument that is no object literal. */
  #notALiteral(
    node: ts.NewExpression,
    store: Store,
    argument: ts.Node | undefined,
  ): void {
    if (store === 'Notifications') {
      this.#file.byHand(
        node,
        'new Notifications(…) takes options that are not an object literal',
        `build new Notifications(new SqliteDatabase(<its database, or open(<its path>, ${journal})>), { clock, maxQueuedNotifications }) with SqliteDatabase of '${moduleOf.SqliteDatabase}'`,
      );
      return;
    }
    if (
      argument !== undefined &&
      (ts.isStringLiteral(argument) ||
        ts.isNoSubstitutionTemplateLiteral(argument) ||
        ts.isTemplateExpression(argument))
    ) {
      this.#file.byHand(
        node,
        'new SqliteJobQueue(path) opens its own file, and the queue now takes the database of its host, which opens and closes the file',
        queuePathStep(this.#file.text(argument)),
      );
      return;
    }
    this.#file.byHand(
      node,
      'new SqliteJobQueue(…) takes a path or options that this cannot read',
      `build new SqliteJobQueue(new SqliteDatabase(<its database>), { … }) with SqliteDatabase of '${moduleOf.SqliteDatabase}', or ${queuePathStep('<its path>')} when it is a path`,
    );
  }

  /** A use of SqliteJobQueueOptions or a removed option type of notify. */
  #typeUse(node: ts.Identifier): void {
    const exported = this.#bindings.get(node.text);
    if (exported === undefined || !isUse(node)) return;
    if (exported === 'SqliteJobQueueOptions') {
      if (readsPathOrDatabase(node))
        this.#file.byHand(
          node,
          'reads path or database of SqliteJobQueueOptions, which no longer has them',
          `pass new SqliteJobQueue a SqliteDatabase of '${moduleOf.SqliteDatabase}' as its first argument, and the options without path and database`,
        );
      return;
    }
    if (!isNotifyOptions(exported)) return;
    this.#file.byHand(
      node,
      `uses ${exported}, which ${notify} no longer exports`,
      notifyOptionSteps[exported],
    );
  }

  /** `export { … } from '<queue or notify>'`, or a local export, of a removed option type. */
  #export(node: ts.ExportDeclaration): void {
    const module = loadedModule(node);
    const clause = node.exportClause;
    if (clause === undefined || !ts.isNamedExports(clause)) return;
    for (const element of clause.elements) {
      const named = (element.propertyName ?? element.name).text;
      const exported =
        module === undefined
          ? this.#bindings.get(named)
          : exportsOf
              .get(module)
              ?.values()
              .find((each) => each === named);
      if (exported !== undefined && isNotifyOptions(exported))
        this.#file.nextStep(
          element,
          `exports ${exported}, which ${notify} no longer exports, so it stays; drop it, and ${notifyOptionSteps[exported]} in the files that import it, by hand.`,
        );
    }
  }

  /** `import('<queue or notify>')` reads a store this cannot follow. */
  #dynamicImport(node: ts.CallExpression): void {
    const module = loadedModule(node);
    if (module === undefined || !isRead(module)) return;
    this.#file.nextStep(
      node,
      `loads '${module}' with import(), whose install, create and options this cannot follow, so it stays; build each store over a SqliteDatabase by hand.`,
    );
  }

  /** `import * as m from '<queue or notify>'` reads a store this cannot follow. */
  #namespaceImport(node: ts.ImportDeclaration): void {
    const module = moduleName(node);
    const bindings = node.importClause?.namedBindings;
    if (
      module === undefined ||
      !isRead(module) ||
      bindings === undefined ||
      !ts.isNamespaceImport(bindings)
    )
      return;
    this.#file.nextStep(
      node,
      `imports '${module}' as a namespace, whose install, create and options this cannot follow, so it stays; build each store over a SqliteDatabase by hand.`,
    );
  }

  /** A member with the comments before it. */
  #memberText(member: ts.ObjectLiteralElementLike): string {
    const { source } = this.#file;
    const comments = ts.getLeadingCommentRanges(
      source.text,
      member.getFullStart(),
    );
    const start = comments?.[0]?.pos ?? member.getStart(source);
    return source.text.slice(start, member.getEnd());
  }

  /** Whether an expression is `NotificationsThread.create`. */
  #isCreate(node: ts.Expression): boolean {
    return (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'create' &&
      ts.isIdentifier(node.expression) &&
      this.#bindings.get(node.expression.text) === 'NotificationsThread'
    );
  }

  /** `new SqliteDatabase(…)`: the first argument of a store of the new API. */
  #isNewDatabase(node: ts.Expression | undefined): boolean {
    if (node === undefined) return false;
    const built = unwrap(node);
    if (ts.isIdentifier(built)) return this.#namesDatabase(built);
    return (
      ts.isNewExpression(built) &&
      this.#file.text(built.expression) ===
        this.#file.imports.local('SqliteDatabase')
    );
  }

  /**
   * Whether the declaration that `name` resolves to, the nearest one in scope
   * above the call, is a SqliteDatabase: a variable built with new
   * SqliteDatabase, or a variable or parameter typed SqliteDatabase. Such a
   * name is already the first argument of the new API.
   */
  #namesDatabase(name: ts.Identifier): boolean {
    const declaration = declarationInScope(name);
    if (declaration === undefined) return false;
    if (
      declaration.type !== undefined &&
      ts.isTypeReferenceNode(declaration.type) &&
      this.#file.text(declaration.type.typeName) ===
        this.#file.imports.local('SqliteDatabase')
    )
      return true;
    return (
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer !== undefined &&
      ts.isNewExpression(unwrap(declaration.initializer)) &&
      this.#isNewDatabase(declaration.initializer)
    );
  }

  /** The store that an identifier of the file names through its import. */
  #store(node: ts.Expression): Store | undefined {
    if (!ts.isIdentifier(node)) return undefined;
    const exported = this.#bindings.get(node.text);
    return exported === 'SqliteJobQueue' || exported === 'Notifications'
      ? exported
      : undefined;
  }
}

/**
 * The parameter or the variable that `name` reads: the first one found from
 * the call up through the enclosing functions and blocks, as a scope resolves
 * it (a var that another block hoists is not followed).
 */
function declarationInScope(
  name: ts.Identifier,
): ts.ParameterDeclaration | ts.VariableDeclaration | undefined {
  const declares = (
    node: ts.ParameterDeclaration | ts.VariableDeclaration,
  ): boolean => ts.isIdentifier(node.name) && node.name.text === name.text;
  const scopes: ts.Node[] = [];
  ts.findAncestor(name.parent, (node) => {
    scopes.push(node);
    return false;
  });
  for (const scope of scopes) {
    if (ts.isFunctionLike(scope)) {
      const parameter = scope.parameters.find(declares);
      if (parameter !== undefined) return parameter;
    }
    if (
      ts.isBlock(scope) ||
      ts.isSourceFile(scope) ||
      ts.isModuleBlock(scope) ||
      ts.isCaseOrDefaultClause(scope)
    )
      for (const statement of scope.statements)
        if (ts.isVariableStatement(statement)) {
          const variable =
            statement.declarationList.declarations.find(declares);
          if (variable !== undefined) return variable;
        }
  }
  return undefined;
}

function isRead(module: string): boolean {
  return module === queue || module === notify || module === notifyThread;
}

function isNotifyOptions(exported: Export): exported is NotifyOptions {
  return Object.hasOwn(notifyOptionSteps, exported);
}

/** Whether an identifier reads the binding: not a name of an import, an export, a member or a property. */
function isUse(node: ts.Identifier): boolean {
  const parent = node.parent;
  return !(
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isExportSpecifier(parent) ||
    (ts.isQualifiedName(parent) && parent.right === node) ||
    ((ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent)) &&
      parent.name === node)
  );
}

/**
 * Whether a reference to SqliteJobQueueOptions reads its path or database:
 * `SqliteJobQueueOptions['path']`, a type argument beside it that names them
 * (`Omit<SqliteJobQueueOptions, 'path'>`), or an object literal with them
 * that a declaration, an `as` or a `satisfies` gives that type.
 */
function readsPathOrDatabase(node: ts.Identifier): boolean {
  const reference = node.parent;
  if (!ts.isTypeReferenceNode(reference) || reference.typeName !== node)
    return false;
  const parent = reference.parent;
  if (ts.isIndexedAccessTypeNode(parent) && parent.objectType === reference)
    return namesPathOrDatabase(parent.indexType);
  if (ts.isTypeReferenceNode(parent))
    return (parent.typeArguments ?? []).some(
      (argument) => argument !== reference && namesPathOrDatabase(argument),
    );
  let value: ts.Expression | undefined;
  if (ts.isVariableDeclaration(parent) && parent.type === reference)
    value = parent.initializer;
  else if (
    (ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) &&
    parent.type === reference
  )
    value = parent.expression;
  const literal = value === undefined ? undefined : unwrap(value);
  return (
    literal !== undefined &&
    ts.isObjectLiteralExpression(literal) &&
    literal.properties.some(
      (property) =>
        property.name !== undefined &&
        (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
        isPathOrDatabase(property.name.text),
    )
  );
}

/** Whether a type names the key path or database, as a literal or a property. */
function namesPathOrDatabase(node: ts.Node): boolean {
  if (ts.isStringLiteral(node) && isPathOrDatabase(node.text)) return true;
  if (
    ts.isPropertySignature(node) &&
    (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
    isPathOrDatabase(node.name.text)
  )
    return true;
  return (
    ts.forEachChild(node, (child) => namesPathOrDatabase(child) || undefined) ??
    false
  );
}

function isPathOrDatabase(key: string): boolean {
  return key === 'path' || key === 'database';
}

/**
 * Whether a statement runs in a transaction of the host: in a function that
 * a call named for a transaction takes (`database.transaction(() => …)`,
 * `transaction(connection, () => …)`), or after an `exec('BEGIN …')` or
 * `exec('SAVEPOINT …')` of a block around it that no COMMIT, END, ROLLBACK or
 * RELEASE after it closed.
 */
function inTransaction(statement: ts.Statement): boolean {
  for (
    let node: ts.Node = statement;
    !ts.isSourceFile(node);
    node = node.parent
  ) {
    const parent = node.parent;
    if (ts.isFunctionLike(node))
      return (
        ts.isCallExpression(parent) &&
        parent.arguments.some((argument) => argument === node) &&
        /transaction/i.test(calleeName(parent))
      );
    if (
      !ts.isBlock(parent) &&
      !ts.isSourceFile(parent) &&
      !ts.isModuleBlock(parent) &&
      !ts.isCaseOrDefaultClause(parent)
    )
      continue;
    let open = false;
    for (const sibling of parent.statements) {
      if (sibling === node) break;
      const sql = execSql(sibling);
      if (sql === undefined) continue;
      if (/^(?:BEGIN|SAVEPOINT)\b/i.test(sql)) open = true;
      else if (/^(?:COMMIT|END|ROLLBACK|RELEASE)\b/i.test(sql)) open = false;
    }
    if (open) return true;
  }
  return false;
}

/** The SQL of a statement `<connection>.exec('<sql>');`. */
function execSql(statement: ts.Statement): string | undefined {
  if (!ts.isExpressionStatement(statement)) return undefined;
  const call = statementCall(statement);
  const expression = unwrap(statement.expression);
  if (
    call?.method !== 'exec' ||
    !ts.isCallExpression(expression) ||
    expression.arguments.length !== 1
  )
    return undefined;
  const [sql] = expression.arguments;
  return sql !== undefined &&
    (ts.isStringLiteral(sql) || ts.isNoSubstitutionTemplateLiteral(sql))
    ? sql.text.trim()
    : undefined;
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return '';
}

/**
 * Whether a try of the function around a node catches what it throws, or a
 * `.catch` of a promise chain around it does.
 */
function caught(node: ts.Node): boolean {
  let inFunction = true;
  for (let each = node; !ts.isSourceFile(each); each = each.parent) {
    const parent = each.parent;
    if (
      inFunction &&
      ts.isTryStatement(parent) &&
      parent.tryBlock === each &&
      parent.catchClause !== undefined
    )
      return true;
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === each &&
      parent.name.text === 'catch'
    )
      return true;
    if (ts.isFunctionLike(each)) inFunction = false;
  }
  return false;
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

/** The first parent that is not a parenthesis. */
function outer(node: ts.Node): ts.Node {
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
  return parent;
}

function unwrap(node: ts.Expression): ts.Expression {
  let each = node;
  while (ts.isParenthesizedExpression(each)) each = each.expression;
  return each;
}
