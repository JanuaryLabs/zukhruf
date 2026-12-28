import {
  ChangeType,
  type StringChange,
  applyChangesToString,
} from '@nx/devkit';
import * as ts from 'typescript';

import {
  cleanupStack,
  prismaCleanup,
} from '../../generators/node-app/source/server.ts';
import { serverTsWithConstants } from '../inline-address-and-default-shutdown/written-before-inline-address.ts';
import { crashRecord } from '../update-0-8-680/written-before-shutdown.ts';
import { part } from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import {
  ServerSource,
  type Span,
  UnprovenServer,
  namesIn,
  reads,
} from './server-source.ts';

export const terminusPackage = '@godaddy/terminus';

interface MovedServer {
  text: string;
  /** What a person must know about the move, each a sentence. */
  notes: string[];
}

type LogForm = 'log.error' | 'logError';

const crashEvents = {
  uncaughtException: 'server.uncaught-exception',
  unhandledRejection: 'server.unhandled-rejection',
} as const;

const shutdownTs = part(
  serverTsWithConstants,
  '// A const: its scope never ends',
  'new Shutdown();\n',
).trimEnd();
const nodeImports = part(
  serverTsWithConstants,
  'import { once }',
  "'node:http';\n",
);
const shutdownImport = part(
  serverTsWithConstants,
  'import { Shutdown,',
  "'@zukhruf/shutdown';",
);
const serveTs = part(
  serverTsWithConstants,
  `try {\n${cleanupStack}`,
  'process.exit();\n}\n',
);
const emptyStack = cleanupStack.slice(0, cleanupStack.indexOf('cleanup.defer'));

/** The names that the new lines bind at the top of the file. */
const newNames = [
  'once',
  'Server',
  'Shutdown',
  'TerminationSignalReceived',
  'shutdown',
  'cleanup',
];
/** The names that go with terminus. */
const goneNames = ['server', 'createTerminus', 'crashed'];

const generatedComments = new Set([
  ...crashRecord.split('\n').filter((line) => line.startsWith('//')),
  '// terminus answers /healthz before Hono sees the request and turns SIGTERM',
  '// into a drained shutdown.',
  '// Before the logs: it logs a failed export.',
]);

const serveBefore = `const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  log.info({ event: 'server.started', port: info.port, address: info.address });
});`;
const throwCrash = 'crashed.signal.throwIfAborted();';
const cleanupBefore = ['await shutdownTelemetry();', 'await flushLogs();'];

/** Moves a server.ts that imports terminus onto Shutdown, or throws an UnprovenServer. */
export function moveServer(path: string, before: string): MovedServer {
  const source = new ServerSource(path, before);
  const { imports } = source;
  const terminusImport = source.importOnly('createTerminus', terminusPackage);
  const serveImport = source.importOnly('serve', '@hono/node-server');

  const terminus = terminusStatement(source, terminusImport);
  const cleanup = moveCleanup(source, provenOnSignal(terminus));
  const server = source.declaration('server');
  if (server === undefined)
    throw new UnprovenServer(terminus, 'has no const server at its top');
  if (!reads(server, serveBefore))
    throw new UnprovenServer(server, 'starts its server in another form');
  const crashed = source.declaration('crashed');
  if (
    crashed !== undefined &&
    !reads(crashed, 'const crashed = new AbortController();')
  )
    throw new UnprovenServer(crashed, 'has a crashed of its own');
  const uncaught = crashHandler(source, terminus, 'uncaughtException');
  const unhandled = crashHandler(source, terminus, 'unhandledRejection');
  if (uncaught.form !== unhandled.form)
    throw new UnprovenServer(
      unhandled.statement,
      'logs its two crashes in two forms',
    );

  const gone: ts.Statement[] = [
    server,
    ...(crashed === undefined ? [] : [crashed]),
    terminus,
    uncaught.statement,
    unhandled.statement,
  ];
  const kept = source.file.statements.filter(
    (statement) => statement !== terminusImport && !gone.includes(statement),
  );
  for (const node of [...kept, ...cleanup.statements]) {
    refuseNames(node, goneNames, 'uses');
    refuseNames(node, newNames, 'has a name that the new lines need,');
  }

  // An error in a line of a person's own ends the process at once, as it did.
  // The listeners of Shutdown would keep a process with an open handle alive.
  const own = kept.filter(
    (statement) => !ts.isImportDeclaration(statement) && !isAddress(statement),
  );
  const shutdownAfter =
    own.at(-1) ??
    imports.findLast((statement) => statement !== terminusImport) ??
    serveImport;
  const startup = imports.findIndex(
    ({ moduleSpecifier }) =>
      ts.isStringLiteral(moduleSpecifier) &&
      moduleSpecifier.text === './startup.ts',
  );
  const afterStartup = imports[startup + 1] ?? serveImport;
  const spans = gone.map((statement) => source.span(statement));
  const moved = applyChangesToString(before, [
    {
      type: ChangeType.Insert,
      index: source.lineStart(source.span(afterStartup).start),
      text: `${nodeImports}\n`,
    },
    remove(source.lines(terminusImport)),
    {
      type: ChangeType.Insert,
      index: serveImport.end,
      text: `\n${shutdownImport}`,
    },
    {
      type: ChangeType.Insert,
      index: source.span(shutdownAfter).end,
      text: `\n\n${shutdownTs}`,
    },
    ...spans.map(({ start, end }) =>
      remove({ start: before.slice(0, start).trimEnd().length, end }),
    ),
  ]).trimEnd();
  const serving =
    uncaught.form === 'logError' ? withLogError(serveTs) : serveTs;
  return {
    text: `${moved}\n\n${serving.replace(cleanupStack, () => cleanup.stack)}`,
    notes: [
      ...movedAhead(source, server, own),
      ...lostComments(source, spans, cleanup.keeps),
    ],
  };
}

function terminusStatement(
  source: ServerSource,
  terminusImport: ts.ImportDeclaration,
): ts.ExpressionStatement {
  const [use, another] = namesIn(source.file, ['createTerminus']).filter(
    ({ parent }) => !ts.isImportSpecifier(parent),
  );
  if (use === undefined)
    throw new UnprovenServer(
      terminusImport,
      'imports createTerminus and does not call it',
    );
  if (another !== undefined)
    throw new UnprovenServer(another, 'uses createTerminus more than once');
  const call = use.parent;
  if (
    !ts.isCallExpression(call) ||
    !ts.isExpressionStatement(call.parent) ||
    call.parent.parent !== source.file
  )
    throw new UnprovenServer(use, 'does not call createTerminus at its top');
  return call.parent;
}

type CleanupMethod = ts.MethodDeclaration & { body: ts.Block };

/** The onSignal of createTerminus, when each other option is one that node-app wrote. */
function provenOnSignal(terminus: ts.ExpressionStatement): CleanupMethod {
  const [server, options, ...others] = ts.isCallExpression(terminus.expression)
    ? terminus.expression.arguments
    : [];
  if (
    server === undefined ||
    !reads(server, 'server') ||
    options === undefined ||
    !ts.isObjectLiteralExpression(options) ||
    others.length > 0
  )
    throw new UnprovenServer(
      terminus,
      'does not call createTerminus with server and an object of options',
    );
  const given = new Map<string, ts.ObjectLiteralElementLike>();
  for (const option of options.properties) {
    const key = option.name?.getText() ?? option.getText();
    if (key !== 'onSignal' && !isKnownOption(key, option))
      throw new UnprovenServer(
        option,
        `gives terminus ${key} in a form that node-app never wrote`,
      );
    given.set(key, option);
  }
  const missing = ['healthChecks', 'useExit0'].find((key) => !given.has(key));
  if (missing !== undefined)
    throw new UnprovenServer(terminus, `gives terminus no ${missing}`);
  const onSignal = given.get('onSignal');
  if (onSignal === undefined)
    throw new UnprovenServer(terminus, 'gives terminus no onSignal');
  if (!isCleanupMethod(onSignal))
    throw new UnprovenServer(
      onSignal,
      'has an onSignal that is not a method async onSignal() { … }',
    );
  return onSignal;
}

function isKnownOption(
  key: string,
  option: ts.ObjectLiteralElementLike,
): boolean {
  switch (key) {
    case 'healthChecks':
      return reads(
        option,
        "healthChecks: { '/healthz': async () => ({ status: 'ok' }) }",
      );
    case 'useExit0':
      return reads(option, 'useExit0: true');
    case 'onShutdown':
      return reads(option, `async onShutdown() { ${throwCrash} }`);
    case 'signals':
      return (
        ts.isPropertyAssignment(option) &&
        ts.isArrayLiteralExpression(option.initializer) &&
        option.initializer.elements.every(
          (signal) =>
            ts.isStringLiteral(signal) &&
            ['SIGINT', 'SIGTERM', 'SIGHUP'].includes(signal.text),
        )
      );
    default:
      return false;
  }
}

function isCleanupMethod(
  option: ts.ObjectLiteralElementLike,
): option is CleanupMethod {
  return (
    ts.isMethodDeclaration(option) &&
    option.body !== undefined &&
    option.asteriskToken === undefined &&
    option.parameters.length === 0 &&
    option.modifiers?.length === 1 &&
    option.modifiers[0]?.kind === ts.SyntaxKind.AsyncKeyword
  );
}

interface Cleanup {
  /** The lines that own the cleanup in the new file. */
  stack: string;
  /** The statements of onSignal that the new file has verbatim. */
  statements: readonly ts.Statement[];
  /** Where the text that the new file has verbatim stands. */
  keeps: Span[];
}

function moveCleanup(source: ServerSource, onSignal: CleanupMethod): Cleanup {
  const statements = [...onSignal.body.statements];
  const [first] = statements;
  const started =
    first !== undefined &&
    reads(first, "log.info({ event: 'server.shutdown.started' });")
      ? statements.shift()
      : undefined;
  const last = statements.at(-1);
  const thrown =
    last !== undefined && reads(last, throwCrash)
      ? statements.pop()
      : undefined;

  const [head, ...rest] = statements;
  if (head === undefined)
    throw new UnprovenServer(onSignal, 'has an onSignal with no cleanup');
  const hasPrisma = reads(head, 'await prisma.$disconnect();');
  const steps = hasPrisma ? rest : statements;
  const comment = source.commentAbove(onSignal);
  const isGenerated =
    started !== undefined &&
    steps.length === cleanupBefore.length &&
    steps.every((step, index) => reads(step, cleanupBefore[index] ?? '')) &&
    source
      .comments(source.span(onSignal))
      .every(({ text }) => generatedComments.has(text));
  if (isGenerated)
    return {
      stack: `${cleanupStack}${hasPrisma ? prismaCleanup : ''}`,
      statements: [],
      keeps: [],
    };

  for (const statement of statements) refuseMethodScope(statement);
  const body = {
    start: started?.end ?? onSignal.body.getStart() + 1,
    end:
      thrown === undefined ? onSignal.body.end - 1 : source.span(thrown).start,
  };
  return {
    stack: `${emptyStack}// The cleanup of this server, as its onSignal had it.
${comment === undefined ? '' : `  ${source.slice(comment)}\n`}  cleanup.defer(async () => {${source.slice(body).trimEnd()}
  });
`,
    statements,
    keeps: comment === undefined ? [body] : [comment, body],
  };
}

/** `this` and `arguments` mean something else in the function of the cleanup stack. */
function refuseMethodScope(node: ts.Node): void {
  if (
    node.kind === ts.SyntaxKind.ThisKeyword ||
    (ts.isIdentifier(node) && node.text === 'arguments')
  )
    throw new UnprovenServer(node, `uses ${node.getText()} in its onSignal`);
  ts.forEachChild(node, refuseMethodScope);
}

/** The one handler of a crash at the top of the file, and how it logs. */
function crashHandler(
  source: ServerSource,
  terminus: ts.Statement,
  crash: keyof typeof crashEvents,
): { statement: ts.Statement; form: LogForm } {
  const [handler, another] = source.file.statements.filter((statement) =>
    listensFor(statement, crash),
  );
  if (handler === undefined)
    throw new UnprovenServer(
      terminus,
      `has no process.on('${crash}') at its top`,
    );
  if (another !== undefined)
    throw new UnprovenServer(another, `has a second process.on('${crash}')`);
  const parameter = /^[^(]*\([^(]*\((\w+)\)/.exec(handler.getText())?.[1];
  if (parameter !== undefined) {
    const event = `event: '${crashEvents[crash]}'`;
    const error = parameter === 'error' ? 'error' : `error: ${parameter}`;
    const logs = {
      'log.error': `log.error({ ${event}, ${error} });`,
      logError: `logError({ ${event} }, ${parameter});`,
    };
    for (const form of ['log.error', 'logError'] as const)
      for (const record of ['', `crashed.abort(${parameter});`])
        if (
          reads(
            handler,
            `process.on('${crash}', (${parameter}) => { ${logs[form]} ${record} process.kill(process.pid, 'SIGTERM'); });`,
          )
        )
          return { statement: handler, form };
  }
  throw new UnprovenServer(
    handler,
    `has a process.on('${crash}') handler of its own`,
  );
}

function listensFor(statement: ts.Statement, event: string): boolean {
  if (
    !ts.isExpressionStatement(statement) ||
    !ts.isCallExpression(statement.expression)
  )
    return false;
  const { expression, arguments: values } = statement.expression;
  const [name] = values;
  return (
    ts.isPropertyAccessExpression(expression) &&
    reads(expression.expression, 'process') &&
    name !== undefined &&
    ts.isStringLiteralLike(name) &&
    name.text === event
  );
}

const isAddress = (statement: ts.Statement): boolean =>
  ts.isVariableStatement(statement) &&
  statement.declarationList.declarations.every(({ name }) =>
    ['port', 'hostname'].includes(name.getText()),
  );

function refuseNames(node: ts.Node, names: string[], what: string): void {
  const [used] = namesIn(node, names);
  if (used !== undefined)
    throw new UnprovenServer(
      used,
      `${what} ${used.text}, in a line of its own`,
    );
}

/** Names the comments of a person on the lines that go. */
function lostComments(
  source: ServerSource,
  gone: readonly Span[],
  keeps: readonly Span[],
): string[] {
  const lines = gone
    .flatMap((span) => withoutKept(span, keeps))
    .flatMap((span) => source.comments(span))
    .filter(({ text }) => !generatedComments.has(text))
    .map(({ line }) => line)
    .toSorted((a, b) => a - b);
  return lines.length === 0
    ? []
    : [
        `The lines that went took comments of yours with them, from ${linesText(lines)} of the old file.`,
      ];
}

/** The parts of a span that no span of `keeps`, which are in the order of the file, has. */
function withoutKept(span: Span, keeps: readonly Span[]): Span[] {
  const parts: Span[] = [];
  let { start } = span;
  for (const kept of keeps) {
    if (kept.start < span.start || kept.end > span.end) continue;
    parts.push({ start, end: kept.start });
    start = kept.end;
  }
  return [...parts, { start, end: span.end }];
}

/** Names the lines of a person that ran after serve(), and now run before the server listens. */
function movedAhead(
  source: ServerSource,
  server: ts.Statement,
  own: readonly ts.Statement[],
): string[] {
  const lines = own
    .filter(({ pos }) => pos >= server.end)
    .map((statement) => source.line(statement));
  return lines.length === 0
    ? []
    : [
        `What stood below serve(), at ${linesText(lines)} of the old file, now runs before the server listens.`,
      ];
}

const linesText = (lines: readonly number[]): string =>
  `${lines.length === 1 ? 'line' : 'lines'} ${lines.join(', ')}`;

const withLogError = (text: string): string =>
  text.replace(
    "log.error({ event: 'server.crashed', error: cause })",
    "logError({ event: 'server.crashed' }, cause)",
  );

const remove = ({ start, end }: Span): StringChange => ({
  type: ChangeType.Delete,
  start,
  length: end - start,
});
