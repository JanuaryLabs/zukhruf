import assert from 'node:assert/strict';

import { type Tree, parseJson, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import {
  appPackageVersions,
  zukhrufVersion,
} from '../../generators/versions.ts';
import { readManifest } from '../../testing/generated-json.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreHostServe } from '../../testing/restore-host-serve.ts';
import { restoreLogFile } from '../../testing/restore-log-file.ts';
import { optionsWithoutMetrics } from '../send-runtime-metrics/written-before-metrics.ts';
import sendBackendLogsOverOtlp from './send-backend-logs-over-otlp.ts';

const name = 'send-backend-logs-over-otlp';
const root = 'apps/backend';
const conventions = '@opentelemetry/semantic-conventions';

/** Removes the dependency that send-runtime-metrics adds. */
function removeRuntime(tree: Tree): void {
  updateJson(
    tree,
    `${root}/package.json`,
    (manifest: { dependencies: Record<string, string> }) => {
      delete manifest.dependencies[
        '@opentelemetry/instrumentation-runtime-node'
      ];
      return manifest;
    },
  );
}

/** The backend that node-app writes now, on the host serve that serve-backends-in-compose then moves. */
const today = async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  restoreHostServe(tree);
  // send-runtime-metrics then adds the metrics.
  replaceIn(tree, 'src/instrumentation.ts', [
    [
      "import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';\n",
      '',
    ],
    [
      `        // Add each library to trace, such as new PgInstrumentation().
        instrumentations: [new RuntimeNodeInstrumentation()],
        // evlog sends the logs.
`,
      optionsWithoutMetrics,
    ],
  ]);
  removeRuntime(tree);
  return tree;
};

const installStep = (packages: string) =>
  `${name}: ${root}/package.json gets ${packages}, which src/logging.ts imports. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`;

/** Each file by path, a JSON file by its value: the order of its keys can differ. */
const contents = (tree: Tree) =>
  new Map<string, unknown>(
    [...fileContents(tree)].map(([path, content = '']) => [
      path,
      path.endsWith('.json') ? parseJson<object>(content) : content,
    ]),
  );

/** The workspace of `today` as node-app 0.8.840 wrote it. */
async function before(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  restoreLogFile(tree);
  removeRuntime(tree);
  return tree;
}

test('an untouched backend ends as a fresh one, and a second run writes nothing', async () => {
  const fresh = await today();
  const tree = await before();
  assert.match(generatedFile(tree, `${root}/src/logging.ts`), /FileSink/);

  const first = await sendBackendLogsOverOtlp(tree);
  const migrated = contents(tree);
  const second = await sendBackendLogsOverOtlp(tree);

  assert.deepEqual(migrated, contents(fresh));
  assert.deepEqual(first, { nextSteps: [installStep('@zukhruf/async')] });
  assert.deepEqual(second, { nextSteps: [] });
  assert.deepEqual(contents(tree), migrated);
});

test('a line that a person added beside the text of node-app stays, and the backend moves', async () => {
  const tree = await before();
  replaceIn(tree, 'src/logging.ts', [
    ["exclude: ['/api/healthz',", "exclude: ['/api/healthz', '/api/metrics',"],
  ]);

  const { nextSteps } = await sendBackendLogsOverOtlp(tree);

  const logging = generatedFile(tree, `${root}/src/logging.ts`);
  assert.match(logging, /'\/api\/metrics'/);
  assert.doesNotMatch(logging, /FileSink|LOG_DIR/);
  assert.deepEqual(nextSteps, [installStep('@zukhruf/async')]);
});

void test.each(
  [
    { change: 'keeps 30 files', from: 'maxFiles: 7', to: 'maxFiles: 30' },
    {
      change: 'gives the sink to another function',
      from: "export { log } from 'evlog';\n",
      to: "export { log } from 'evlog';\n\nexport const closeLog = () => file?.flush();\n",
    },
    {
      change: 'has an OTLP sink of its own',
      from: '...(file === undefined ? [] : [file.plugin()])',
      to: 'otlp.plugin()',
    },
  ],
  ({ change, from, to }) =>
    test(`a backend whose logging.ts ${change} stays as a whole, with one next step`, async () => {
      const tree = await before();
      replaceIn(tree, 'src/logging.ts', [[from, to]]);
      const untouched = fileContents(tree);

      const { nextSteps } = await sendBackendLogsOverOtlp(tree);

      assert.deepEqual(fileContents(tree), untouched);
      assert.deepEqual(nextSteps, [
        `${name}: ${root}/src/logging.ts lost the lines node-app wrote, so ${root} stays as it is. By hand: send the logs with new RemoteSink('otlp', createOTLPDrain(…)) when OTEL_EXPORTER_OTLP_ENDPOINT is set, as a new node-app does, and remove the FileSink and LOG_DIR`,
      ]);
    }),
);

void test.each(
  [
    {
      file: 'src/env.ts',
      from: 'LOG_DIR: z.string().min(1).optional()',
      to: "LOG_DIR: z.string().default('logs')",
      step: 'lost the lines node-app wrote for LOG_DIR, so it stays. Remove LOG_DIR: src/logging.ts writes no log file',
    },
    {
      file: '.env.example',
      from: 'LOG_DIR=.evlog/logs/backend',
      to: 'LOG_DIR=logs',
      step: 'lost the lines node-app wrote for LOG_DIR, so it stays. Remove LOG_DIR: src/logging.ts writes no log file',
    },
    {
      file: 'src/instrumentation.ts',
      from: '[ATTR_SERVICE_NAME]: service',
      to: "[ATTR_SERVICE_NAME]: 'orders'",
      step: 'lost the lines node-app wrote, so it stays. Give the spans the resourceAttributes of src/logging.ts, so that they name the same service, version and environment as the logs, and limit sdk.shutdown() to lastExportMs of that file, so that the stop ends before Docker kills it',
    },
    {
      file: 'src/instrumentation.ts',
      from: 'await sdk?.shutdown();',
      to: 'await sdk?.shutdown().catch(() => {});',
      step: 'lost the lines node-app wrote, so it stays. Give the spans the resourceAttributes of src/logging.ts, so that they name the same service, version and environment as the logs, and limit sdk.shutdown() to lastExportMs of that file, so that the stop ends before Docker kills it',
    },
    {
      file: 'src/server.ts',
      from: '    await flushLogs();\n',
      to: '    await flushLogs();\n    await closeQueue();\n',
      step: 'lost the lines node-app wrote, so it stays. In onSignal, call shutdownTelemetry() before flushLogs(), so that the event of a failed export still reaches the collector',
    },
  ],
  ({ file, from, to, step }) =>
    test(`a ${file} that a person changed stays, with a next step, and the other files move`, async () => {
      const tree = await before();
      replaceIn(tree, file, [[from, to]]);
      const own = generatedFile(tree, `${root}/${file}`);
      const fresh = await today();

      const { nextSteps } = await sendBackendLogsOverOtlp(tree);

      const expected = contents(fresh).set(`${root}/${file}`, own);
      assert.deepEqual(contents(tree), expected);
      assert.deepEqual(nextSteps, [
        installStep('@zukhruf/async'),
        `${name}: ${root}/${file} ${step}`,
      ]);
    }),
);

test('a backend with no OpenTelemetry start gets the package that logging.ts imports, and a next step to install it', async () => {
  const tree = await before();
  tree.delete(`${root}/src/instrumentation.ts`);
  updateJson(
    tree,
    `${root}/package.json`,
    (manifest: { dependencies: Record<string, string> }) => {
      delete manifest.dependencies['@opentelemetry/semantic-conventions'];
      return manifest;
    },
  );

  const { nextSteps } = await sendBackendLogsOverOtlp(tree);

  assert.equal(
    readManifest(tree, `${root}/package.json`).dependencies[conventions],
    appPackageVersions[conventions],
  );
  assert.equal(
    readManifest(tree, `${root}/package.json`).dependencies['@zukhruf/async'],
    zukhrufVersion,
  );
  assert.equal(tree.exists(`${root}/src/instrumentation.ts`), false);
  assert.deepEqual(nextSteps, [
    installStep(`${conventions} and @zukhruf/async`),
  ]);
});

/** The backend of node-app 0.8.639 to 0.8.730 after the migration of 0.8.817: it logs no warning, so Node prints each one. */
async function beforeTheListener(dockerfileLine: string): Promise<Tree> {
  const tree = await before();
  replaceIn(tree, 'src/logging.ts', [
    [
      `
// A warning of Node or of a package, such as the logs that a sink dropped.
// NODE_NO_WARNINGS=1, in serve and in the image, stops Node's own line on
// stderr, which is not JSON.
process.on('warning', (warning) => {
  log.warn({ event: 'process.warning', error: warning });
});
`,
      '',
    ],
    ['initLogger, log, toLoggerConfig', 'initLogger, toLoggerConfig'],
  ]);
  replaceIn(tree, 'Dockerfile', [
    [
      `# Every line of the log is JSON: logging.ts logs each warning of Node, and the
# OpenTelemetry SDK prints a refused batch as JSON at error.
ENV NODE_NO_WARNINGS=1 OTEL_LOG_LEVEL=warn
`,
      dockerfileLine,
    ],
  ]);
  updateJson(
    tree,
    `${root}/package.json`,
    (manifest: {
      nx: { targets: { serve: { options: { env: Record<string, string> } } } };
    }) => {
      delete manifest.nx.targets.serve.options.env['NODE_NO_WARNINGS'];
      return manifest;
    },
  );
  return tree;
}

test('a backend that logs no warning gets the listener, which reports dropped logs as JSON, and the variable that stops the line of Node', async () => {
  const tree = await beforeTheListener('ENV OTEL_LOG_LEVEL=warn\n');

  const { nextSteps } = await sendBackendLogsOverOtlp(tree);

  assert.deepEqual(contents(tree), contents(await today()));
  assert.deepEqual(nextSteps, [installStep('@zukhruf/async')]);
});

test('a Dockerfile that names NODE_NO_WARNINGS already stays, with a next step', async () => {
  const own = 'ENV NODE_NO_WARNINGS=0 OTEL_LOG_LEVEL=warn\n';
  const tree = await beforeTheListener(own);

  const { nextSteps } = await sendBackendLogsOverOtlp(tree);

  assert.ok(generatedFile(tree, `${root}/Dockerfile`).includes(own));
  assert.deepEqual(nextSteps, [
    installStep('@zukhruf/async'),
    `${name}: ${root}/Dockerfile lost the lines node-app wrote, so it stays. Set NODE_NO_WARNINGS=1 in its last stage: src/logging.ts logs each warning, and without the variable Node prints it a second time, not as JSON`,
  ]);
});
