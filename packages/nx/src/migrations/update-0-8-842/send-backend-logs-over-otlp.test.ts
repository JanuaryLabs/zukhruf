import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, parseJson, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { zukhrufVersion } from '../../generators/versions.ts';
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

test('a line that a person added beside the text of node-app stays, and the backend moves', async () => {
  const tree = await before();
  replaceIn(tree, 'src/logging.ts', [
    ["exclude: ['/api/healthz',", "exclude: ['/api/healthz', '/api/metrics',"],
  ]);

  const { nextSteps } = await sendBackendLogsOverOtlp(tree);

  const logging = generatedFile(tree, `${root}/src/logging.ts`);
  assert.match(logging, /'\/api\/metrics'/);
  assert.doesNotMatch(logging, /FileSink|LOG_DIR/);
  assert.deepEqual(nextSteps, [
    installStep(`@zukhruf/async ${zukhrufVersion}`),
  ]);
});

test('a backend whose logging.ts keeps 30 files stays as a whole, with one next step', async () => {
  const tree = await before();
  replaceIn(tree, 'src/logging.ts', [['maxFiles: 7', 'maxFiles: 30']]);
  const untouched = fileContents(tree);

  const { nextSteps } = await sendBackendLogsOverOtlp(tree);

  assert.deepEqual(fileContents(tree), untouched);
  assert.deepEqual(nextSteps, [
    `${name}: ${root}/src/logging.ts lost the lines node-app wrote, so ${root} stays as it is. By hand: send the logs with new RemoteSink('otlp', createOTLPDrain(…)) when OTEL_EXPORTER_OTLP_ENDPOINT is set, as a new node-app does, and remove the FileSink and LOG_DIR`,
  ]);
});

test('a src/server.ts that a person changed stays, with a next step, and the other files move', async () => {
  const file = 'src/server.ts';
  const step =
    'lost the lines node-app wrote, so it stays. In onSignal, call shutdownTelemetry() before flushLogs(), so that the event of a failed export still reaches the collector';
  const tree = await before();
  replaceIn(tree, file, [
    [
      '    await flushLogs();\n',
      '    await flushLogs();\n    await closeQueue();\n',
    ],
  ]);
  const own = generatedFile(tree, `${root}/${file}`);
  const fresh = await today();

  const { nextSteps } = await sendBackendLogsOverOtlp(tree);

  const expected = contents(fresh).set(`${root}/${file}`, own);
  assert.deepEqual(contents(tree), expected);
  assert.deepEqual(nextSteps, [
    installStep(`@zukhruf/async ${zukhrufVersion}`),
    `${name}: ${root}/${file} ${step}`,
  ]);
});
