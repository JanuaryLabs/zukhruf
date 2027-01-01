import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { zukhrufVersion } from '../../generators/versions.ts';
import { readManifest } from '../../testing/generated-json.ts';
import { fileContents, generatorTree } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreProtocolChoice } from '../../testing/restore-protocol-choice.ts';
import { restoreRemoteSink } from '../../testing/restore-remote-sink.ts';
import sendLogRecordsAndOneOtlpFormat from './send-log-records-and-one-otlp-format.ts';

const name = 'send-log-records-and-one-otlp-format';
const root = 'apps/backend';
const manifestPath = `${root}/package.json`;
const jsonExporter = '@opentelemetry/exporter-trace-otlp-http';
const install =
  'Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change';
const exporterStep = `${name}: ${manifestPath} loses ${jsonExporter}, which no file imports. ${install}`;

/** The workspace that node-app writes now, with the logging.ts from before #12174. */
async function today(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  restoreRemoteSink(tree);
  return tree;
}

/** The workspace of `today` as node-app wrote it before #12026 and #12029. */
async function before(): Promise<Tree> {
  const tree = await today();
  restoreProtocolChoice(tree);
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

test('a backend that node-app wrote, with an instrumentation that a person added, ends as a fresh one with it, and a second run changes nothing', async () => {
  const add = (tree: Tree) => {
    replaceIn(tree, 'src/instrumentation.ts', [
      [
        '[new RuntimeNodeInstrumentation()]',
        '[new PgInstrumentation(), new RuntimeNodeInstrumentation()]',
      ],
    ]);
  };
  const tree = await today();
  add(tree);
  const expected = fileContents(tree);
  restoreProtocolChoice(tree);
  add(tree);

  const { nextSteps } = await sendLogRecordsAndOneOtlpFormat(tree);
  const moved = fileContents(tree);
  const second = await sendLogRecordsAndOneOtlpFormat(tree);

  assert.deepEqual(moved, expected);
  assert.deepEqual(nextSteps, [exporterStep]);
  assert.deepEqual(fileContents(tree), moved);
  assert.deepEqual(second.nextSteps, []);
});

test('a @zukhruf/evlog from before sendLogRecordsToEvlog moves to its pin, and an exporter that another file imports stays', async () => {
  const tree = await before();
  declare(tree, { '@zukhruf/evlog': '0.0.1' });
  tree.write(`${root}/src/own.ts`, `import '${jsonExporter}';\n`);

  const { nextSteps } = await sendLogRecordsAndOneOtlpFormat(tree);

  const { dependencies } = readManifest(tree, manifestPath);
  assert.equal(dependencies['@zukhruf/evlog'], zukhrufVersion);
  assert.equal(dependencies[jsonExporter], '0.303.0');
  assert.deepEqual(nextSteps, [
    `${name}: ${manifestPath} gets @zukhruf/evlog ${zukhrufVersion}. ${install}`,
  ]);
});

test('files that a person changed stay, and each gets a next step', async () => {
  const tree = await before();
  replaceIn(tree, 'src/instrumentation.ts', [
    ['  // evlog sends the logs.\n', ''],
    ['new JsonTraceExporter()', 'new JsonTraceExporter({ headers })'],
  ]);
  replaceIn(tree, 'src/logging.ts', [
    ['    resourceAttributes,\n  }),', '    resourceAttributes: mine,\n  }),'],
  ]);
  const own = fileContents(tree);

  const { nextSteps } = await sendLogRecordsAndOneOtlpFormat(tree);

  assert.deepEqual(fileContents(tree), own);
  assert.deepEqual(nextSteps, [
    `${name}: ${root}/src/instrumentation.ts is not as node-app wrote it, so it stays. By hand: logRecordProcessors: [] loses each log record that an instrumentation emits. Import sendLogRecordsToEvlog from @zukhruf/evlog/opentelemetry, which @zukhruf/evlog has since 0.8.888, and write logRecordProcessors: [sendLogRecordsToEvlog()]`,
    `${name}: ${root}/src/instrumentation.ts is not as node-app wrote it, so it stays. By hand: send the spans as protobuf only: give the BatchSpanProcessor exporter: new OTLPTraceExporter() of @opentelemetry/exporter-trace-otlp-proto, and remove ${jsonExporter} from the package.json when no file imports it`,
    `${name}: ${root}/src/logging.ts is not as node-app wrote it, so it stays. By hand: give createOTLPDrain protocol: 'http/json', because the protobuf encoder of evlog blocks the event loop about 40 times longer`,
    `${name}: after that, remove OTEL_EXPORTER_OTLP_PROTOCOL and OTEL_EXPORTER_OTLP_LOGS_PROTOCOL from ${root}/src/env.ts`,
  ]);
});

test('one next step names each env file that sets a removed variable, and no comment', async () => {
  const tree = await before();
  tree.write(
    `${root}/.env`,
    'OTEL_EXPORTER_OTLP_PROTOCOL=http/json\nOTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json\n',
  );
  tree.write('.env', '# OTEL_EXPORTER_OTLP_PROTOCOL=http/json\n');

  const { nextSteps } = await sendLogRecordsAndOneOtlpFormat(tree);

  assert.deepEqual(nextSteps, [
    exporterStep,
    `${name}: the spans of ${root} leave as protobuf and its logs as JSON, with no variable for either. Remove each setting that was made for it: OTEL_EXPORTER_OTLP_PROTOCOL and OTEL_EXPORTER_OTLP_LOGS_PROTOCOL in ${root}/.env. One of OTEL_EXPORTER_OTLP_PROTOCOL that stays picks the format of the metrics alone, and no check refuses grpc there`,
  ]);
});
