import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import { appPackageVersions } from '../../generators/versions.ts';
import { backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn, replaceText } from '../../testing/replace-in.ts';
import sendRuntimeMetrics from './send-runtime-metrics.ts';
import { optionsWithoutMetrics } from './written-before-metrics.ts';

const name = 'send-runtime-metrics';
const root = 'apps/backend';
const runtime = '@opentelemetry/instrumentation-runtime-node';
const metricsTtl = '      HYPERDX_OTEL_EXPORTER_METRICS_TTL: 168h\n';
const spansTtl = '      HYPERDX_OTEL_EXPORTER_TRACES_TTL: 168h\n';

const installStep = (backend = root) =>
  `${name}: ${backend}/package.json gets ${runtime} ${appPackageVersions[runtime]}, which src/instrumentation.ts imports. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`;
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
async function before(): Promise<Tree> {
  const tree = await backendToday();
  restoreInstrumentation(tree, root);
  replaceText(tree, 'compose.yml', metricsTtl, '');
  return tree;
}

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
