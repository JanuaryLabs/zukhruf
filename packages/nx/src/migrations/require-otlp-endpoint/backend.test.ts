import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { replaceIn, replaceText } from '../../testing/replace-in.ts';
import { restoreAddressConstants } from '../../testing/restore-address-constants.ts';
import { restoreOptionalEndpoint } from '../../testing/restore-optional-endpoint.ts';
import { requireInBackends } from './backend.ts';

const name = 'require-otlp-endpoint';
const root = 'apps/backend';
const collectorLine =
  'OTEL_EXPORTER_OTLP_ENDPOINT=http://telemetry-collector:4318\n';

const addedStep = (files: string, address: string) =>
  `${name}: ${files} OTEL_EXPORTER_OTLP_ENDPOINT=${address}, because without it the server stops at its start. Git does not carry .env: add this line to ${root}/.env in each other clone`;
const staysStep = (file: string, byHand: string) =>
  `${name}: ${root}/${file} is not as node-app wrote it, so it stays. By hand: ${byHand}`;
const unsetStep = (file: string, byHand: string) =>
  `${name}: ${root}/${file} stays, because ${root}/src/env.ts does not require OTEL_EXPORTER_OTLP_ENDPOINT. By hand, once it does: ${byHand}`;
const loggingByHand =
  'build the RemoteSink with no branch for an unset OTEL_EXPORTER_OTLP_ENDPOINT';
const instrumentationByHand =
  'start the SDK with no branch for an unset OTEL_EXPORTER_OTLP_ENDPOINT';
const unsetSteps = [
  unsetStep('src/logging.ts', loggingByHand),
  unsetStep('src/instrumentation.ts', instrumentationByHand),
];
const envStep = (address: string, last = '') =>
  staysStep(
    'src/env.ts',
    `declare OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }), so that a server with no collector stops at its start, and give ${root}/.env.example and the .env of each clone the line OTEL_EXPORTER_OTLP_ENDPOINT=${address} where they name no collector${last}`,
  );

/** The workspace that the generators write, with the server.ts of 0.8.867. */
async function today(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  restoreAddressConstants(tree);
  return tree;
}

/** The workspace of `today` as the generators of 0.8.860 wrote it. */
async function before(): Promise<Tree> {
  const tree = await today();
  restoreOptionalEndpoint(tree);
  return tree;
}

/** The paths of the files that differ between two states of a workspace. */
const changed = (
  from: ReturnType<typeof fileContents>,
  to: ReturnType<typeof fileContents>,
) =>
  [...to]
    .filter(([path, content]) => from.get(path) !== content)
    .map(([path]) => path)
    .toSorted();

test('an instrumentation and a plugin that a person added stay, and both files move', async () => {
  const tree = await before();
  replaceIn(tree, 'src/instrumentation.ts', [
    [
      '[new RuntimeNodeInstrumentation()]',
      '[new RuntimeNodeInstrumentation(), new PgInstrumentation()]',
    ],
  ]);
  replaceIn(tree, 'src/logging.ts', [
    ['[otlp.plugin()])]', '[otlp.plugin()]), mine()]'],
  ]);

  const { nextSteps } = await requireInBackends(tree);

  assert.deepEqual(nextSteps, []);
  assert.match(
    generatedFile(tree, `${root}/src/instrumentation.ts`),
    /^const sdk = startNodeSdk\(\{\n[\s\S]*new PgInstrumentation\(\)/m,
  );
  assert.match(
    generatedFile(tree, `${root}/src/logging.ts`),
    /^ {2}plugins: \[traceContext\(\), otlp\.plugin\(\), mine\(\)\],$/m,
  );
});

test('a src/logging.ts that a person changed stays, with one next step, and the other files move', async () => {
  const file = 'src/logging.ts';
  const tree = await today();
  const fresh = fileContents(tree);
  restoreOptionalEndpoint(tree);
  replaceIn(tree, file, [
    ['if (otlp === undefined) return;', 'if (!otlp) return;'],
  ]);
  const own = generatedFile(tree, `${root}/${file}`);

  const { nextSteps } = await requireInBackends(tree);

  assert.deepEqual(nextSteps, [staysStep(file, loggingByHand)]);
  assert.equal(generatedFile(tree, `${root}/${file}`), own);
  assert.deepEqual(changed(fresh, fileContents(tree)), [`${root}/${file}`]);
});

test('an env.ts whose endpoint a person made optional in another form stays, with the env files, logging.ts and instrumentation.ts, and each gets a step', async () => {
  const tree = await before();
  replaceIn(tree, 'src/env.ts', [
    ['z.url().optional(),', 'z.string().optional(),'],
  ]);
  for (const file of ['.env.example', '.env'])
    replaceIn(tree, file, [[collectorLine, '']]);
  const own = fileContents(tree);

  const { nextSteps } = await requireInBackends(tree);

  assert.deepEqual(nextSteps, [
    envStep('http://telemetry-collector:4318'),
    ...unsetSteps,
  ]);
  assert.deepEqual(changed(own, fileContents(tree)), [
    `${root}/src/testing/stack.ts`,
  ]);
});

test('a .env with no line for the endpoint gets the one of .env.example, with a next step for the other clones', async () => {
  const tree = await before();
  replaceText(tree, `${root}/.env`, collectorLine, '');
  replaceText(
    tree,
    `${root}/.env.example`,
    'http://telemetry-collector:4318',
    'https://otlp.example.com',
  );

  const { nextSteps } = await requireInBackends(tree);

  assert.match(
    generatedFile(tree, `${root}/.env`),
    /^OTEL_EXPORTER_OTLP_ENDPOINT=https:\/\/otlp\.example\.com$/m,
  );
  assert.deepEqual(nextSteps, [
    addedStep(`${root}/.env gets`, 'https://otlp.example.com'),
  ]);
});

test('a .env that names a collector keeps it, and a .env.example with no line gets the collector of compose.yml', async () => {
  const tree = await before();
  replaceText(tree, `${root}/.env.example`, collectorLine, '');
  replaceText(
    tree,
    `${root}/.env`,
    'http://telemetry-collector:4318',
    'https://otlp.example.com',
  );

  const { nextSteps } = await requireInBackends(tree);

  assert.match(
    generatedFile(tree, `${root}/.env`),
    /^OTEL_EXPORTER_OTLP_ENDPOINT=https:\/\/otlp\.example\.com$/m,
  );
  assert.ok(
    generatedFile(tree, `${root}/.env.example`).includes(collectorLine),
  );
  assert.deepEqual(nextSteps, [
    addedStep(`${root}/.env.example gets`, 'http://telemetry-collector:4318'),
  ]);
});

test('a harness that starts the server as a process gets a next step until its env names the endpoint', async () => {
  const tree = await before();
  const path = `${root}/src/testing/server.ts`;
  tree.write(path, "export const env = { HOST: '127.0.0.1' };\n");

  const first = await requireInBackends(tree);
  tree.write(
    path,
    "export const env = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2' };\n",
  );
  const second = await requireInBackends(tree);

  assert.deepEqual(first.nextSteps, [
    `${name}: ${path} starts the server with no OTEL_EXPORTER_OTLP_ENDPOINT, so each test that uses it stops at the start. By hand: give its env OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2'`,
  ]);
  assert.deepEqual(second.nextSteps, []);
});

test('each test file that gives the endpoint in variables gets a step, when stack.ts moves and after it, and a file that only reads the name gets none', async () => {
  const tree = await before();
  const given = `${root}/src/routes/otlp.test.ts`;
  tree.write(
    given,
    `await startServer(t, {
  profiles: ['telemetry'],
  variables: {
    PATH_PREFIX: \`/\${prefix}\`,
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://telemetry-collector:4318',
  },
});
`,
  );
  tree.write(
    `${root}/src/reads.test.ts`,
    `await startServer(t, { variables: { PAGE_SIZE: '20' } });
const settings = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2' };
`,
  );

  const first = await requireInBackends(tree);
  const second = await requireInBackends(tree);

  const step = `${name}: ${given} gives OTEL_EXPORTER_OTLP_ENDPOINT in variables, which startServer no longer takes, so the test does not compile. By hand: delete that line; profiles: ['telemetry'] alone gives the stack its collector and the address`;
  assert.deepEqual(first.nextSteps, [step]);
  assert.deepEqual(second.nextSteps, [step]);
});
