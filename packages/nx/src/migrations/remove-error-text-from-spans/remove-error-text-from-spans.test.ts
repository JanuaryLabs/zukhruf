import assert from 'node:assert/strict';
import { join } from 'node:path';

import { type Tree, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { zukhrufVersion } from '../../generators/versions.ts';
import { readManifest } from '../../testing/generated-json.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreOptionalEndpoint } from '../../testing/restore-optional-endpoint.ts';
import { restoreSpanProcessors } from '../../testing/restore-span-processors.ts';
import removeErrorTextFromSpans from './remove-error-text-from-spans.ts';

const name = 'remove-error-text-from-spans';
const root = 'apps/backend';
const path = `${root}/src/instrumentation.ts`;
const manifestPath = `${root}/package.json`;

const installStep = `${name}: ${manifestPath} gets @opentelemetry/exporter-trace-otlp-http, @opentelemetry/exporter-trace-otlp-proto, @opentelemetry/sdk-trace, which src/instrumentation.ts imports. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`;
const ownListStep = `${name}: ${path} has its own spanProcessors with no removeErrorText(), so it stays, and a span can hold the text of an error, which can quote a value of the data. By hand: use removeErrorText() of @zukhruf/evlog/opentelemetry, which @zukhruf/evlog has since 0.8.869. Add these two lines, the second one first in the list:
import { removeErrorText } from '@zukhruf/evlog/opentelemetry';
removeErrorText(),`;
const changedStep = `${name}: ${path} is not as node-app wrote it, so it stays, and a span can hold the text of an error, which can quote a value of the data. By hand: use removeErrorText() of @zukhruf/evlog/opentelemetry, which @zukhruf/evlog has since 0.8.869. Add @opentelemetry/exporter-trace-otlp-http 0.303.0, @opentelemetry/exporter-trace-otlp-proto 0.303.0, @opentelemetry/sdk-trace 3.2.0 to the dependencies of ${root}, these imports to the file:
import { OTLPTraceExporter as JsonTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as ProtobufTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';
import { removeErrorText } from '@zukhruf/evlog/opentelemetry';
and this option to startNodeSdk (with this list the SDK no longer reads OTEL_TRACES_EXPORTER, OTEL_EXPORTER_OTLP_TRACES_PROTOCOL or OTEL_BSP_*):
  // A list here replaces the SDK's own processors, so it must name the exporter too.
  spanProcessors: [
    removeErrorText(),
    new BatchSpanProcessor({
      exporter:
        process.env.OTEL_EXPORTER_OTLP_PROTOCOL === 'http/json'
          ? new JsonTraceExporter()
          : new ProtobufTraceExporter(),
    }),
  ],`;

/** The step for a declared @zukhruf/evlog that has no removeErrorText(). */
const withRaise = (step: string) =>
  step.replace(
    'since 0.8.869.',
    `since 0.8.869. ${manifestPath} declares 0.8.868, so raise it.`,
  );

/** The workspace that node-app writes now. */
async function today(bundler: 'esbuild' | 'none' = 'esbuild'): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root, bundler });
  return tree;
}

/** The workspace of `today` as node-app wrote it before #11901. */
async function before(bundler: 'esbuild' | 'none' = 'esbuild'): Promise<Tree> {
  const tree = await today(bundler);
  restoreSpanProcessors(tree);
  return tree;
}

function declare(tree: Tree, versions: Record<string, string>): void {
  updateJson(
    tree,
    manifestPath,
    (manifest: { dependencies: Record<string, string> }) => ({
      ...manifest,
      dependencies: { ...manifest.dependencies, ...versions },
    }),
  );
}

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`a backend of --bundler=${bundler} ends as a fresh one, and a second run changes nothing`, async () => {
    const tree = await before(bundler);
    const old = fileContents(tree);

    const first = await removeErrorTextFromSpans(tree);
    const migrated = fileContents(tree);
    const second = await removeErrorTextFromSpans(tree);

    const fresh = await today(bundler);
    assert.notEqual(old.get(path), generatedFile(fresh, path));
    assert.equal(migrated.get(path), generatedFile(fresh, path));
    assert.deepEqual(
      readManifest(tree, manifestPath),
      readManifest(fresh, manifestPath),
    );
    assert.deepEqual(first, { nextSteps: [installStep] });
    assert.deepEqual(fileContents(tree), migrated);
    assert.deepEqual(second, { nextSteps: [] });
  }),
);

test('each of two backends moves', async () => {
  const tree = await today();
  await nodeAppGenerator(tree, { directory: 'apps/worker' });
  const fresh = generatedFile(tree, path);
  restoreSpanProcessors(tree);

  const { nextSteps } = await removeErrorTextFromSpans(tree);

  for (const backend of [root, 'apps/worker'])
    assert.equal(
      generatedFile(tree, `${backend}/src/instrumentation.ts`),
      fresh,
    );
  assert.deepEqual(nextSteps, [
    installStep,
    installStep.replace(root, 'apps/worker'),
  ]);
});

test('an instrumentation that a person added stays, and the file moves', async () => {
  const tree = await before();
  replaceIn(tree, 'src/instrumentation.ts', [
    [
      '[new RuntimeNodeInstrumentation()]',
      '[new RuntimeNodeInstrumentation(), new PgInstrumentation()]',
    ],
  ]);

  const { nextSteps } = await removeErrorTextFromSpans(tree);

  const moved = generatedFile(tree, path);
  assert.match(moved, /^ {4}removeErrorText\(\),$/m);
  assert.match(moved, /new PgInstrumentation\(\)/);
  assert.deepEqual(nextSteps, [installStep]);
});

test('an own list of span processors stays, with one next step until it has the remover', async () => {
  const tree = await before();
  declare(tree, { '@zukhruf/evlog': '0.8.869' });
  replaceIn(tree, 'src/instrumentation.ts', [
    [
      '  resourceAttributes,\n  //',
      '  resourceAttributes,\n  spanProcessors: [mine()],\n  //',
    ],
  ]);
  const own = fileContents(tree);

  const without = await removeErrorTextFromSpans(tree);
  const untouched = fileContents(tree);
  replaceIn(tree, 'src/instrumentation.ts', [
    ['[mine()]', '[removeErrorText(), mine()]'],
  ]);
  const byHand = fileContents(tree);
  const withRemover = await removeErrorTextFromSpans(tree);

  assert.deepEqual(untouched, own);
  assert.deepEqual(without.nextSteps, [ownListStep]);
  assert.deepEqual(fileContents(tree), byHand);
  assert.deepEqual(withRemover.nextSteps, []);
});

void test.each(
  [
    {
      what: 'a start of the SDK that a person changed',
      change: (tree: Tree) => {
        replaceIn(tree, 'src/instrumentation.ts', [
          ['const sdk = startNodeSdk({', 'export const sdk = startNodeSdk({'],
          ['  resourceAttributes,\n', '  resourceAttributes: mine,\n'],
        ]);
      },
    },
    {
      what: 'the branch for an unset endpoint of 0.8.860',
      change: restoreOptionalEndpoint,
    },
    {
      what: 'an import of its own from @opentelemetry/sdk-trace',
      change: (tree: Tree) => {
        replaceIn(tree, 'src/instrumentation.ts', [
          [
            "from '@opentelemetry/sdk-node';\n",
            "from '@opentelemetry/sdk-node';\nimport { AlwaysOnSampler } from '@opentelemetry/sdk-trace';\n",
          ],
        ]);
      },
    },
  ],
  ({ what, change }) =>
    test(`an instrumentation.ts with ${what} stays, and one next step gives the lines to add`, async () => {
      const tree = await before();
      declare(tree, { '@zukhruf/evlog': '0.8.869' });
      change(tree);
      const own = fileContents(tree);

      const { nextSteps } = await removeErrorTextFromSpans(tree);

      assert.deepEqual(fileContents(tree), own);
      assert.deepEqual(nextSteps, [changedStep]);
    }),
);

test('a backend with no instrumentation.ts gets one step that says that it sends no spans', async () => {
  const tree = await before();
  tree.delete(path);
  const own = fileContents(tree);

  const { nextSteps } = await removeErrorTextFromSpans(tree);

  assert.deepEqual(fileContents(tree), own);
  assert.deepEqual(nextSteps, [
    `${name}: ${root} sends no spans, because src/instrumentation.ts is missing. By hand: start the OpenTelemetry SDK in src/instrumentation.ts, with removeErrorText() of @zukhruf/evlog/opentelemetry, which @zukhruf/evlog has since 0.8.869, first in its spanProcessors`,
  ]);
});

void test.each(
  [
    {
      what: 'an own list',
      from: '  resourceAttributes,\n  //',
      to: '  resourceAttributes,\n  spanProcessors: [mine()],\n  //',
      step: ownListStep,
    },
    {
      what: 'a changed start of the SDK',
      from: '  resourceAttributes,\n',
      to: '  resourceAttributes: mine,\n',
      step: changedStep,
    },
  ],
  ({ what, from, to, step }) =>
    test(`the step by hand for ${what} says to raise a @zukhruf/evlog that has no removeErrorText()`, async () => {
      const tree = await before();
      declare(tree, { '@zukhruf/evlog': '0.8.868' });
      replaceIn(tree, 'src/instrumentation.ts', [[from, to]]);

      const { nextSteps } = await removeErrorTextFromSpans(tree);

      assert.deepEqual(nextSteps, [withRaise(step)]);
    }),
);

test('a @zukhruf/evlog from before removeErrorText and an older @opentelemetry/sdk-trace move to their pins, and an exporter that the backend has already keeps its version', async () => {
  const tree = await before();
  declare(tree, {
    '@zukhruf/evlog': '0.0.1',
    '@opentelemetry/sdk-trace': '3.1.2',
    '@opentelemetry/exporter-trace-otlp-http': '0.302.0',
  });

  const { nextSteps } = await removeErrorTextFromSpans(tree);

  const { dependencies } = readManifest(tree, manifestPath);
  assert.equal(dependencies['@zukhruf/evlog'], zukhrufVersion);
  assert.equal(dependencies['@opentelemetry/sdk-trace'], '3.2.0');
  assert.equal(
    dependencies['@opentelemetry/exporter-trace-otlp-http'],
    '0.302.0',
  );
  assert.deepEqual(nextSteps, [
    installStep.replace(
      '@opentelemetry/exporter-trace-otlp-http, @opentelemetry/exporter-trace-otlp-proto, @opentelemetry/sdk-trace',
      `@opentelemetry/exporter-trace-otlp-proto, @zukhruf/evlog ${zukhrufVersion}, @opentelemetry/sdk-trace 3.2.0`,
    ),
  ]);
});

test('a backend whose own settings pick the exporter or the batches moves, with one next step that names each setting and no comment line', async () => {
  const tree = await before();
  const append = (file: string, lines: string) => {
    tree.write(file, `${tree.read(file, 'utf-8') ?? ''}\n${lines}\n`);
  };
  append(`${root}/.env`, 'export OTEL_TRACES_EXPORTER=none');
  append(`${root}/.env.example`, '# OTEL_TRACES_EXPORTER=none');
  append(
    `${root}/Dockerfile`,
    '# OTEL_TRACES_EXPORTER is for the image\nENV OTEL_BSP_SCHEDULE_DELAY=100 \\\n  OTEL_BSP_MAX_QUEUE_SIZE=10',
  );
  append(
    'compose.yml',
    'x-telemetry:\n  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: http/json # not OTEL_TRACES_EXPORTER',
  );
  append('.env', 'OTEL_BSP_EXPORT_TIMEOUT=100');
  append('.env.example', 'OTEL_BSP_EXPORT_TIMEOUT=');

  const first = await removeErrorTextFromSpans(tree);
  const second = await removeErrorTextFromSpans(tree);

  assert.match(generatedFile(tree, path), /^ {4}removeErrorText\(\),$/m);
  assert.deepEqual(first.nextSteps, [
    installStep,
    `${name}: the spans of ${root} now always leave by OTLP in the format of OTEL_EXPORTER_OTLP_PROTOCOL, so these settings no longer have an effect on it. Remove each one that was set for it: OTEL_TRACES_EXPORTER in ${root}/.env, OTEL_BSP_SCHEDULE_DELAY and OTEL_BSP_MAX_QUEUE_SIZE in ${root}/Dockerfile, OTEL_EXPORTER_OTLP_TRACES_PROTOCOL in compose.yml, OTEL_BSP_EXPORT_TIMEOUT in .env, OTEL_BSP_EXPORT_TIMEOUT in .env.example`,
  ]);
  assert.deepEqual(second.nextSteps, []);
});

test('the dependencies get each package that the file imports, also when node-app needs fewer', async () => {
  const proto = '@opentelemetry/exporter-trace-otlp-proto';
  // A process of its own, because the probe changes the packages of node-app.
  const probe = `
import { spanDependencies } from './src/generators/node-app/project/package-json.ts';
import nodeAppGenerator from './src/generators/node-app/generator.ts';
import { generatorTree } from './src/testing/generator-tree.ts';
import { restoreSpanProcessors } from './src/testing/restore-span-processors.ts';
import removeErrorTextFromSpans from './src/migrations/remove-error-text-from-spans/remove-error-text-from-spans.ts';

const tree = generatorTree();
await nodeAppGenerator(tree, { directory: '${root}' });
restoreSpanProcessors(tree);
delete spanDependencies['${proto}'];
await removeErrorTextFromSpans(tree);
const [source, manifest] = ['${path}', '${manifestPath}'].map((file) => tree.read(file, 'utf-8'));
console.log(source.includes('${proto}') + ' ' + JSON.parse(manifest).dependencies['${proto}']);
`;

  const { stdout } = await new Command(
    process.execPath,
    ['--conditions=@zukhruf/source', '--input-type=module', '--eval', probe],
    {
      env: process.env,
      clock: globalThis,
      cwd: join(import.meta.dirname, '../../..'),
    },
  ).run();

  assert.equal(stdout.trim().split('\n').at(-1), 'true 0.303.0');
});
