import assert from 'node:assert/strict';

import { type Tree, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { removeTelemetry } from '../../testing/remove-telemetry.ts';
import { replaceIn, replaceText } from '../../testing/replace-in.ts';
import { restoreLogFile } from '../../testing/restore-log-file.ts';
import sendBackendLogsOverOtlp from '../update-0-8-842/send-backend-logs-over-otlp.ts';
import sendRuntimeMetrics from './send-runtime-metrics.ts';
import { optionsWithoutMetrics } from './written-before-metrics.ts';

const name = 'send-runtime-metrics';
const root = 'apps/backend';
const runtime = '@opentelemetry/instrumentation-runtime-node';
const metricsTtl = '      HYPERDX_OTEL_EXPORTER_METRICS_TTL: 168h\n';
const spansTtl = '      HYPERDX_OTEL_EXPORTER_TRACES_TTL: 168h\n';

const installStep = (backend = root) =>
  `${name}: ${backend}/package.json gets ${runtime}, which src/instrumentation.ts imports. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`;
const changedStep = `${name}: ${root}/src/instrumentation.ts lost the lines node-app wrote, so it stays. To send the metrics of Node (event loop delay, heap, garbage collection), add ${runtime} 0.40.0 to the dependencies of ${root}, give startNodeSdk new RuntimeNodeInstrumentation() in instrumentations, and remove metricReaders: [], which sends no metric`;

function removeRuntime(tree: Tree, backend: string): void {
  updateJson(
    tree,
    `${backend}/package.json`,
    (manifest: { dependencies: Record<string, string> }) => {
      delete manifest.dependencies[
        '@opentelemetry/instrumentation-runtime-node'
      ];
      return manifest;
    },
  );
}

/** Brings a backend of today back to the one of 0.8.854, which sent no metrics. */
function restoreInstrumentation(tree: Tree, backend: string): void {
  const path = `${backend}/src/instrumentation.ts`;
  replaceText(
    tree,
    path,
    `import { RuntimeNodeInstrumentation } from '${runtime}';\n`,
    '',
  );
  replaceText(
    tree,
    path,
    `        // Add each library to trace, such as new PgInstrumentation().
        instrumentations: [new RuntimeNodeInstrumentation()],
        // evlog sends the logs.
`,
    optionsWithoutMetrics,
  );
  removeRuntime(tree, backend);
}

/** The workspace of `backendToday` as node-app 0.8.854 wrote it. */
async function before(bundler?: 'esbuild' | 'none'): Promise<Tree> {
  const tree = await backendToday(undefined, bundler);
  restoreInstrumentation(tree, root);
  replaceText(tree, 'compose.yml', metricsTtl, '');
  return tree;
}

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`a backend of --bundler=${bundler} ends as a fresh one, and a second run writes nothing`, async () => {
    const tree = await before(bundler);

    const first = await sendRuntimeMetrics(tree);
    const migrated = fileContents(tree);
    const second = await sendRuntimeMetrics(tree);

    const fresh = await backendToday(undefined, bundler);
    for (const path of [`${root}/src/instrumentation.ts`, 'compose.yml'])
      assert.equal(migrated.get(path), generatedFile(fresh, path));
    assert.deepEqual(
      JSON.parse(generatedFile(tree, `${root}/package.json`)),
      JSON.parse(generatedFile(fresh, `${root}/package.json`)),
    );
    assert.deepEqual(first, { nextSteps: [installStep()] });
    assert.deepEqual(second, { nextSteps: [] });
    assert.deepEqual(fileContents(tree), migrated);
  }),
);

test('each of two backends moves, and their one collector gets one line', async () => {
  const tree = await backendToday(async (workspace) => {
    await nodeAppGenerator(workspace, { directory: 'apps/worker' });
  });
  for (const backend of [root, 'apps/worker'])
    restoreInstrumentation(tree, backend);
  replaceText(tree, 'compose.yml', metricsTtl, '');

  const { nextSteps } = await sendRuntimeMetrics(tree);

  for (const backend of [root, 'apps/worker'])
    assert.match(
      generatedFile(tree, `${backend}/src/instrumentation.ts`),
      /instrumentations: \[new RuntimeNodeInstrumentation\(\)\]/,
    );
  assert.equal(generatedFile(tree, 'compose.yml').split(metricsTtl).length, 2);
  assert.deepEqual(nextSteps, [installStep(), installStep('apps/worker')]);
});

test('an instrumentation.ts that a person changed stays, with one next step, and the collector still moves', async () => {
  const tree = await before();
  replaceIn(tree, 'src/instrumentation.ts', [
    ['instrumentations: [],', 'instrumentations: [new PgInstrumentation()],'],
  ]);
  const untouched = fileContents(tree);

  const { nextSteps } = await sendRuntimeMetrics(tree);

  const changed = [...fileContents(tree)]
    .filter(([path, content]) => untouched.get(path) !== content)
    .map(([path]) => path);
  assert.deepEqual(changed, ['compose.yml']);
  assert.deepEqual(nextSteps, [changedStep]);
});

test('a line that a person added beside the text of node-app stays, and the file moves', async () => {
  const tree = await before();
  const own = '\nexport const isTraced = sdk !== undefined;\n';
  const path = `${root}/src/instrumentation.ts`;
  tree.write(path, generatedFile(tree, path) + own);

  const { nextSteps } = await sendRuntimeMetrics(tree);

  const moved = generatedFile(tree, path);
  assert.match(moved, /new RuntimeNodeInstrumentation\(\)/);
  assert.doesNotMatch(moved, /metricReaders/);
  assert.ok(moved.endsWith(own));
  assert.deepEqual(nextSteps, [installStep()]);
});

test('a person who sends the runtime metrics with a reader of his own gets no step', async () => {
  const tree = await backendToday();
  replaceIn(tree, 'src/instrumentation.ts', [
    [
      '        logRecordProcessors: [],\n',
      '        logRecordProcessors: [],\n        metricReaders: [reader],\n',
    ],
  ]);
  const untouched = fileContents(tree);

  const { nextSteps } = await sendRuntimeMetrics(tree);

  assert.deepEqual(nextSteps, []);
  assert.deepEqual(fileContents(tree), untouched);
});

test('a compose.yml with no telemetry stays, and the backend moves', async () => {
  const tree = await backendToday();
  removeTelemetry(tree);
  restoreInstrumentation(tree, root);
  const compose = generatedFile(tree, 'compose.yml');

  const { nextSteps } = await sendRuntimeMetrics(tree);

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
  assert.deepEqual(nextSteps, [installStep()]);
});

test('a collector that a person gave more memory and a longer retention keeps the metrics as long as the spans', async () => {
  const tree = await before();
  replaceText(tree, 'compose.yml', spansTtl, spansTtl.replace('168h', '720h'));
  replaceText(
    tree,
    'compose.yml',
    'clickstack-otel-collector:2\n    mem_limit: 256m',
    'clickstack-otel-collector:2\n    mem_limit: 1g # ours',
  );

  const { nextSteps } = await sendRuntimeMetrics(tree);

  assert.match(
    generatedFile(tree, 'compose.yml'),
    /mem_limit: 1g # ours\n(?: {4}.*\n)*? {6}HYPERDX_OTEL_EXPORTER_TRACES_TTL: 720h\n {6}HYPERDX_OTEL_EXPORTER_METRICS_TTL: 720h\n/,
  );
  assert.deepEqual(nextSteps, [installStep()]);
});

test('a collector whose variables hold an anchor stays, with a next step', async () => {
  const tree = await before();
  replaceText(
    tree,
    'compose.yml',
    '    environment:\n      CLICKHOUSE_ENDPOINT:',
    '    environment: &collector\n      CLICKHOUSE_ENDPOINT:',
  );
  const compose = generatedFile(tree, 'compose.yml');

  const { nextSteps } = await sendRuntimeMetrics(tree);

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
  assert.deepEqual(nextSteps, [
    `${name}: telemetry-collector in compose.yml has an anchor or another profile, so it stays, and ClickHouse keeps the metrics for 30 days. By hand: give its environment {"HYPERDX_OTEL_EXPORTER_METRICS_TTL":"168h"}`,
    installStep(),
  ]);
});

test('a collector whose variables are a list stays, with a next step until the list has the retention of the metrics', async () => {
  const tree = await before();
  const list = `    environment:
      - CLICKHOUSE_ENDPOINT=tcp://telemetry-clickhouse:9000
      - HYPERDX_OTEL_EXPORTER_TRACES_TTL=720h
`;
  const compose = generatedFile(tree, 'compose.yml').replace(
    / {4}environment:\n {6}CLICKHOUSE_ENDPOINT:.*\n(?: {6}.*\n)*/,
    list,
  );
  assert.ok(compose.includes(list));
  tree.write('compose.yml', compose);

  const { nextSteps } = await sendRuntimeMetrics(tree);
  const untouched = generatedFile(tree, 'compose.yml');
  tree.write(
    'compose.yml',
    compose.replace(
      list,
      `${list}      - HYPERDX_OTEL_EXPORTER_METRICS_TTL=720h\n`,
    ),
  );
  const { nextSteps: afterTheStep } = await sendRuntimeMetrics(tree);

  assert.equal(untouched, compose);
  assert.deepEqual(nextSteps, [
    `${name}: telemetry-collector in compose.yml has an environment that is no map, so it stays, and ClickHouse keeps the metrics for 30 days. By hand: give its environment HYPERDX_OTEL_EXPORTER_METRICS_TTL with the value of HYPERDX_OTEL_EXPORTER_TRACES_TTL`,
    installStep(),
  ]);
  assert.deepEqual(afterTheStep, []);
});

test('a backend of 0.8.841 with an instrumentation of its own crosses send-backend-logs-over-otlp and gets no import that it does not declare', async () => {
  const tree = await backendToday();
  restoreLogFile(tree);
  removeRuntime(tree, root);
  replaceIn(tree, 'src/instrumentation.ts', [
    ['instrumentations: [],', 'instrumentations: [new PgInstrumentation()],'],
  ]);

  await sendBackendLogsOverOtlp(tree);
  const { nextSteps } = await sendRuntimeMetrics(tree);

  const instrumentation = generatedFile(tree, `${root}/src/instrumentation.ts`);
  assert.match(instrumentation, /untilAborted\(sdk\.shutdown\(\)/);
  assert.ok(!instrumentation.includes(runtime), instrumentation);
  assert.ok(!generatedFile(tree, `${root}/package.json`).includes(runtime));
  assert.deepEqual(nextSteps, [changedStep]);
});

test('a backend of 0.8.841 that sends the runtime metrics already gets the limit of its stop, and no step', async () => {
  const tree = await backendToday();
  restoreLogFile(tree);
  removeRuntime(tree, root);
  replaceIn(tree, 'src/instrumentation.ts', [
    [
      "import { startNodeSdk } from '@opentelemetry/sdk-node';\n",
      `import { RuntimeNodeInstrumentation } from '${runtime}';\nimport { startNodeSdk } from '@opentelemetry/sdk-node';\n`,
    ],
    [
      'instrumentations: [],',
      'instrumentations: [new RuntimeNodeInstrumentation()],',
    ],
    ['        metricReaders: [],\n', ''],
  ]);

  await sendBackendLogsOverOtlp(tree);
  const { nextSteps } = await sendRuntimeMetrics(tree);

  const instrumentation = generatedFile(tree, `${root}/src/instrumentation.ts`);
  assert.match(instrumentation, /untilAborted\(sdk\.shutdown\(\)/);
  assert.equal(instrumentation.split(runtime).length, 2);
  assert.deepEqual(nextSteps, []);
});

test('a backend of 0.8.840 that send-backend-logs-over-otlp moves in the same run ends with the instrumentation of a fresh one', async () => {
  const tree = await backendToday();
  restoreLogFile(tree);
  removeRuntime(tree, root);

  await sendBackendLogsOverOtlp(tree);
  const { nextSteps } = await sendRuntimeMetrics(tree);

  const path = `${root}/src/instrumentation.ts`;
  assert.equal(
    generatedFile(tree, path),
    generatedFile(await backendToday(), path),
  );
  assert.deepEqual(nextSteps, [installStep()]);
});
