import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { zukhrufVersion } from '../../generators/versions.ts';
import { readManifest } from '../../testing/generated-json.ts';
import { fileContents, generatorTree } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreSpanProcessors } from '../../testing/restore-span-processors.ts';
import removeErrorTextFromSpans from './remove-error-text-from-spans.ts';

const name = 'remove-error-text-from-spans';
const root = 'apps/backend';
const path = `${root}/src/instrumentation.ts`;
const manifestPath = `${root}/package.json`;

const installStep = `${name}: ${manifestPath} gets @opentelemetry/exporter-trace-otlp-http 0.303.0, @opentelemetry/exporter-trace-otlp-proto 0.303.0, @opentelemetry/sdk-trace 3.2.0, which src/instrumentation.ts imports. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`;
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

/** The workspace that node-app writes now. */
async function today(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  return tree;
}

/** The workspace of `today` as node-app wrote it before #11901. */
async function before(): Promise<Tree> {
  const tree = await today();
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

test('an instrumentation.ts with a start of the SDK that a person changed stays, and one next step gives the lines to add', async () => {
  const change = (tree: Tree) => {
    replaceIn(tree, 'src/instrumentation.ts', [
      ['const sdk = startNodeSdk({', 'export const sdk = startNodeSdk({'],
      ['  resourceAttributes,\n', '  resourceAttributes: mine,\n'],
    ]);
  };
  const tree = await before();
  declare(tree, { '@zukhruf/evlog': '0.8.869' });
  change(tree);
  const own = fileContents(tree);

  const { nextSteps } = await removeErrorTextFromSpans(tree);

  assert.deepEqual(fileContents(tree), own);
  assert.deepEqual(nextSteps, [changedStep]);
});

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
      '@opentelemetry/exporter-trace-otlp-http 0.303.0, @opentelemetry/exporter-trace-otlp-proto 0.303.0, @opentelemetry/sdk-trace 3.2.0',
      `@opentelemetry/exporter-trace-otlp-proto 0.303.0, @zukhruf/evlog ${zukhrufVersion}, @opentelemetry/sdk-trace 3.2.0`,
    ),
  ]);
});
