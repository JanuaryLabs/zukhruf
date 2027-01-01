import { type Tree, joinPathFragments } from '@nx/devkit';
import * as ts from 'typescript';

import { appDirectory } from '../../generators/app-directory.ts';
import {
  addEnvEntry,
  entryStart,
  envEntry,
} from '../../generators/env-file.ts';
import { collectorEndpoint } from '../../generators/node-app/image/telemetry.ts';
import { collectorEntry } from '../../generators/node-app/source/env-example.ts';
import { envTs } from '../../generators/node-app/source/env.ts';
import { instrumentationTs } from '../../generators/node-app/source/instrumentation.ts';
import { testingStackTs } from '../../generators/node-app/source/stack.ts';
import { loggingTsWithRemoteSink } from '../send-logs-through-opentelemetry/written-before-opentelemetry-logs.ts';
import {
  type Edits,
  edit,
  part,
} from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import { isServedInStack, migrateBackends, sourceFiles } from '../workspace.ts';
import {
  instrumentationTsWithOptionalEndpoint,
  loggingTsWithOptionalEndpoint,
  optionalEndpoint,
  readsThree,
  testingStackTsWithoutEndpoint,
  unsetComment,
} from './written-before-required-endpoint.ts';

const endpoint = 'OTEL_EXPORTER_OTLP_ENDPOINT';
const headers = 'OTEL_EXPORTER_OTLP_HEADERS';
/** The collector of a backend that runs on the machine itself, as the comment of .env.example named it up to 0.8.843. */
const hostCollector = 'http://127.0.0.1:4318';
const refusingAddress = 'http://127.0.0.1:2';

/** What node-app wrote from `start` to `end`, before and now. */
const replaced = (before: string, now: string, start: string, end: string) =>
  [part(before, start, end), part(now, start, end)] as const;

// No edit reads what the names and the port of an app change.
const app = {
  name: 'backend',
  projectName: 'backend',
  rootOffset: '../../',
  port: 3000,
};
const env = envTs(app.port);
const loggingBefore = loggingTsWithOptionalEndpoint(app.name);
const logging = loggingTsWithRemoteSink(app.name);
const stackBefore = testingStackTsWithoutEndpoint(app);
const stack = testingStackTs(app);

const envEdits: Edits = [
  [readsThree, part(env, '  // logging.ts reads', ' The\n')],
  [optionalEndpoint, part(env, '  // The OTLP collector', '/ }),\n')],
];

interface Source {
  path: string;
  /** Whether the file has no unset endpoint left, by this migration or by hand. */
  isMoved: (text: string) => boolean;
  edits: Edits;
  byHand: string;
}

/** The files that send the telemetry, which had a branch for an unset endpoint. */
const senders: Source[] = [
  {
    path: 'src/logging.ts',
    isMoved: (text) => !text.includes(endpoint),
    edits: [
      replaced(loggingBefore, logging, 'const otlp', 'new RemoteSink(\n'),
      [
        'traceContext(), ...(otlp === undefined ? [] : [otlp.plugin()])',
        'traceContext(), otlp.plugin()',
      ],
      replaced(loggingBefore, logging, 'function flushLogs', '  using limit'),
    ],
    byHand: `build the RemoteSink with no branch for an unset ${endpoint}`,
  },
  {
    path: 'src/instrumentation.ts',
    isMoved: (text) => !text.includes(endpoint),
    edits: [
      replaced(
        instrumentationTsWithOptionalEndpoint,
        instrumentationTs,
        'const sdk',
        'startNodeSdk({\n',
      ),
      replaced(
        instrumentationTsWithOptionalEndpoint,
        instrumentationTs,
        'function shutdownTelemetry',
        '  using limit',
      ),
    ],
    byHand: `start the SDK with no branch for an unset ${endpoint}`,
  },
];

const harness: Source = {
  path: 'src/testing/stack.ts',
  isMoved: (text) => text.includes(endpoint),
  edits: [
    [
      "  ALLOWED_ORIGINS: 'http://localhost',\n",
      part(stack, '  // Port 2', "ALLOWED_ORIGINS: 'http://localhost',\n"),
    ],
    [
      part(stackBefore, '    variables?:', '\n'),
      part(stack, '    variables?:', '\n    };\n'),
    ],
    [
      part(stackBefore, '  const given = ', '\n'),
      part(stack, '  const given = ', '\n  };\n'),
    ],
    ["        start: ['", "        start: [\n          '"],
    [
      "'],\n        logDirectory",
      `',\n${part(stack, '          // The app waits', '        logDirectory')}`,
    ],
  ],
  byHand: `give each stack ${endpoint}: ${refusingAddress}, or ${collectorEndpoint} when the test names the profile telemetry, which also starts telemetry-mcp`,
};

/** The backend half of require-otlp-endpoint (#11746): a backend always sends its logs, spans and metrics. */
export function requireInBackends(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(tree, 'require-otlp-endpoint', (root) => {
    const envSteps = requireInEnv(tree, root);
    const envPath = joinPathFragments(root, 'src/env.ts');
    const envText = tree.read(envPath, 'utf-8');
    const moveSender =
      envText !== null && requiresEndpoint(envPath, envText)
        ? moveSource
        : keepSender;
    return [
      ...missingSenders(tree, root),
      ...envSteps,
      ...senders.flatMap((source) => moveSender(tree, root, source)),
      ...moveSource(tree, root, harness),
      ...testsWithEndpoint(tree, root),
      ...processHarness(tree, root),
    ];
  });
}

function requireInEnv(tree: Tree, root: string): string[] {
  const file = joinPathFragments(root, 'src/env.ts');
  const text = tree.read(file, 'utf-8');
  if (text === null) return [];
  if (!requiresEndpoint(file, text)) {
    const moved = edit(text, envEdits);
    // The env files stay too: an env.ts of a person can refuse the endpoint alone.
    if (moved === undefined) return [envByHand(tree, root, file, text)];
    tree.write(file, moved);
  }
  return completeEnvFiles(tree, root);
}

/** A call of zod that lets a missing key pass. A union with z.undefined() does not. */
const passesMissingKey =
  /\.(?:optional|exactOptional|nullish|_?default|prefault|catch|preprocess)\(|\bz\s*\.transform\(/;

/** Whether each schema of the file that declares the endpoint requires it. */
function requiresEndpoint(path: string, text: string): boolean {
  const schemas: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText() === endpoint)
      schemas.push(node.initializer.getText());
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  return (
    schemas.length > 0 &&
    schemas.every(
      (schema) => /^z\s*\./.test(schema) && !passesMissingKey.test(schema),
    )
  );
}

function envByHand(
  tree: Tree,
  root: string,
  file: string,
  text: string,
): string {
  const pair = text.includes(headers)
    ? `. This env.ts also reads ${headers}, so a file that gets the endpoint needs the headers of that collector beside it: an env.ts that takes the two as a pair refuses the endpoint alone`
    : '';
  return `${file} is not as node-app wrote it, so it stays. By hand: declare ${endpoint}: z.url({ protocol: /^https?$/ }), so that a server with no collector stops at its start, and give ${joinPathFragments(root, '.env.example')} and the .env of each clone the line ${endpoint}=${collectorOf(tree, root)} where they name no collector${pair}`;
}

/** The step for a backend that is older than the telemetry. */
function missingSenders(tree: Tree, root: string): string[] {
  const logging = tree.read(joinPathFragments(root, 'src/logging.ts'), 'utf-8');
  const sendsLogs = logging?.includes('createOTLPDrain') === true;
  const hasSdk = tree.exists(joinPathFragments(root, 'src/instrumentation.ts'));
  const noDrain = 'src/logging.ts has no createOTLPDrain';
  const noSdk = 'src/instrumentation.ts is missing';
  const sendLogs = 'send the logs with createOTLPDrain in src/logging.ts';
  const startSdk = 'start the OpenTelemetry SDK in src/instrumentation.ts';
  if (sendsLogs && hasSdk) return [];
  if (sendsLogs)
    return [
      `${root} sends no spans and no metrics, because ${noSdk}. By hand: ${startSdk}`,
    ];
  if (hasSdk)
    return [`${root} sends no logs, because ${noDrain}. By hand: ${sendLogs}`];
  return [
    `${root} sends nothing to the collector, because ${noDrain} and ${noSdk}. By hand: ${sendLogs} and ${startSdk}`,
  ];
}

/** The step for a sender whose branch for an unset endpoint env.ts still needs. */
function keepSender(
  tree: Tree,
  root: string,
  { path, isMoved, byHand }: Source,
): string[] {
  const file = joinPathFragments(root, path);
  const text = tree.read(file, 'utf-8');
  if (text === null || isMoved(text)) return [];
  return [
    `${file} stays, because ${joinPathFragments(root, 'src/env.ts')} does not require ${endpoint}. By hand, once it does: ${byHand}`,
  ];
}

function moveSource(
  tree: Tree,
  root: string,
  { path, isMoved, edits, byHand }: Source,
): string[] {
  const file = joinPathFragments(root, path);
  const text = tree.read(file, 'utf-8');
  if (text === null || isMoved(text)) return [];
  const moved = edit(text, edits);
  if (moved === undefined)
    return [
      `${file} is not as node-app wrote it, so it stays. By hand: ${byHand}`,
    ];
  tree.write(file, moved);
  return [];
}

/** A step for each test that gives startServer the endpoint, which its type refuses. */
function testsWithEndpoint(tree: Tree, root: string): string[] {
  const stack = tree.read(joinPathFragments(root, harness.path), 'utf-8');
  // A harness of a person can take the endpoint: only the type of node-app refuses it.
  if (stack?.includes(`${endpoint}?: never`) !== true) return [];
  return sourceFiles(tree, joinPathFragments(root, 'src'))
    .filter(
      (path) =>
        path.endsWith('.test.ts') &&
        givesEndpoint(path, tree.read(path, 'utf-8') ?? ''),
    )
    .map(
      (path) =>
        `${path} gives ${endpoint} in variables, which startServer no longer takes, so the test does not compile. By hand: delete that line; profiles: ['telemetry'] alone gives the stack its collector and the address`,
    );
}

/** Whether an object literal named `variables` in the file holds the endpoint. */
function givesEndpoint(path: string, text: string): boolean {
  const visit = (node: ts.Node): boolean =>
    ((ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) &&
      node.name.getText() === 'variables' &&
      node.initializer !== undefined &&
      ts.isObjectLiteralExpression(node.initializer) &&
      node.initializer.properties.some((property) =>
        [endpoint, `'${endpoint}'`].includes(property.name?.getText() ?? ''),
      )) ||
    ts.forEachChild(node, visit) === true;
  return visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
}

/** The harness of a backend that test-backends-in-stack left, which starts the server as a process. */
function processHarness(tree: Tree, root: string): string[] {
  const path = joinPathFragments(root, 'src/testing/server.ts');
  const text = tree.read(path, 'utf-8');
  if (text === null || text.includes(endpoint)) return [];
  return [
    `${path} starts the server with no ${endpoint}, so each test that uses it stops at the start. By hand: give its env ${endpoint}: '${refusingAddress}'`,
  ];
}

/** The collector that .env.example names, or the one of this machine. */
function collectorOf(tree: Tree, root: string): string {
  const example = tree.read(joinPathFragments(root, '.env.example'), 'utf-8');
  const named = example === null ? undefined : envEntry(example, endpoint);
  if (named !== undefined && named !== '') return named;
  return isServedInStack(tree, appDirectory(root))
    ? collectorEndpoint
    : hostCollector;
}

function completeEnvFiles(tree: Tree, root: string): string[] {
  const value = collectorOf(tree, root);
  const envPath = joinPathFragments(root, '.env');
  const added = [joinPathFragments(root, '.env.example'), envPath].filter(
    (path) => nameCollector(tree, path, value),
  );
  if (added.length === 0) return [];
  return [
    `${added.join(' and ')} ${added.length === 1 ? 'gets' : 'get'} ${endpoint}=${value}, because without it the server stops at its start. Git does not carry .env: add this line to ${envPath} in each other clone`,
  ];
}

/** Whether the file is there and named no collector, which it does now. */
function nameCollector(tree: Tree, path: string, value: string): boolean {
  const content = tree.read(path, 'utf-8');
  if (content === null) return false;
  const named = envEntry(content, endpoint);
  const moved = withCollector(content, named, value).replace(
    unsetComment,
    part(collectorEntry, '# The OTLP collector', '\n'),
  );
  if (moved !== content) tree.write(path, moved);
  addEnvEntry(tree, path, endpoint, value);
  return named === undefined || named === '';
}

/** Fills the line of the endpoint that is empty, or the one that is a comment. */
function withCollector(
  content: string,
  named: string | undefined,
  value: string,
): string {
  if (named === undefined)
    return content.replace(
      `# ${endpoint}=${hostCollector}\n`,
      () => `${endpoint}=${value}\n`,
    );
  if (named !== '') return content;
  return content.replace(
    new RegExp(`(${entryStart(endpoint)}).*$`, 'gm'),
    (_line, start: string) => `${start}${value}`,
  );
}
