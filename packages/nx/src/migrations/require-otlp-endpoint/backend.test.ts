import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import authGenerator from '../../generators/auth/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { removeOpentelemetry } from '../../testing/remove-opentelemetry.ts';
import { replaceIn, replaceText } from '../../testing/replace-in.ts';
import { restoreAddressConstants } from '../../testing/restore-address-constants.ts';
import { restoreOptionalEndpoint } from '../../testing/restore-optional-endpoint.ts';
import sendCompactLogs from '../send-compact-logs/send-compact-logs.ts';
import sendRuntimeMetrics from '../send-runtime-metrics/send-runtime-metrics.ts';
import startBackendsWithOpentelemetry from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import sendBackendLogsOverOtlp from '../update-0-8-842/send-backend-logs-over-otlp.ts';
import { requireInBackends } from './backend.ts';
import { testingStackTsWithoutEndpoint } from './written-before-required-endpoint.ts';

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

type Wired = 'alone' | 'with prisma and auth';

/** The workspace that the generators write, with the server.ts of 0.8.867. */
async function today(wired: Wired = 'alone'): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  if (wired === 'with prisma and auth') {
    await prismaGenerator(tree, { directory: 'packages/db', backend: root });
    await authGenerator(tree, { backend: root, db: 'packages/db' });
  }
  restoreAddressConstants(tree);
  return tree;
}

/** The workspace of `today` as the generators of 0.8.860 wrote it. */
async function before(wired?: Wired): Promise<Tree> {
  const tree = await today(wired);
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

void test.each(['alone', 'with prisma and auth'] as const, (wired) =>
  test(`a backend of 0.8.860 ${wired} ends as a fresh one, and a second run changes nothing`, async () => {
    const tree = await today(wired);
    const fresh = fileContents(tree);
    restoreOptionalEndpoint(tree);
    const old = fileContents(tree);

    const first = await requireInBackends(tree);
    const migrated = fileContents(tree);
    const second = await requireInBackends(tree);

    assert.deepEqual(
      changed(fresh, old),
      [
        '.env',
        '.env.example',
        'src/env.ts',
        'src/instrumentation.ts',
        'src/logging.ts',
        'src/testing/stack.ts',
      ].map((file) => `${root}/${file}`),
    );
    assert.deepEqual(migrated, fresh);
    assert.deepEqual(first, { nextSteps: [] });
    assert.deepEqual(fileContents(tree), migrated);
    assert.deepEqual(second, { nextSteps: [] });
  }),
);

test('the harness that the other tests start from is the one of 0.8.860', async () => {
  const tree = await before();

  assert.equal(
    generatedFile(tree, `${root}/src/testing/stack.ts`),
    testingStackTsWithoutEndpoint({
      name: 'backend',
      projectName: '@acme/backend',
      rootOffset: '../../',
      port: 3000,
    }),
  );
});

test('each of two backends moves', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  await nodeAppGenerator(tree, { directory: 'apps/worker' });
  restoreAddressConstants(tree);
  const fresh = fileContents(tree);
  restoreOptionalEndpoint(tree);

  const { nextSteps } = await requireInBackends(tree);

  assert.deepEqual(fileContents(tree), fresh);
  assert.deepEqual(nextSteps, []);
});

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

void test.each(
  [
    {
      file: 'src/logging.ts',
      from: 'if (otlp === undefined) return;',
      to: 'if (!otlp) return;',
      byHand: loggingByHand,
    },
    {
      file: 'src/instrumentation.ts',
      from: 'if (sdk === undefined) return;',
      to: 'if (!sdk) return;',
      byHand: instrumentationByHand,
    },
    {
      file: 'src/testing/stack.ts',
      from: 'const given = { ...settings, ...variables };',
      to: "const given = { ...settings, ...variables, PAGE_SIZE: '20' };",
      byHand:
        'give each stack OTEL_EXPORTER_OTLP_ENDPOINT: http://127.0.0.1:2, or http://telemetry-collector:4318 when the test names the profile telemetry, which also starts telemetry-mcp',
    },
  ],
  ({ file, from, to, byHand }) =>
    test(`a ${file} that a person changed stays, with one next step, and the other files move`, async () => {
      const tree = await today();
      const fresh = fileContents(tree);
      restoreOptionalEndpoint(tree);
      replaceIn(tree, file, [[from, to]]);
      const own = generatedFile(tree, `${root}/${file}`);

      const { nextSteps } = await requireInBackends(tree);

      assert.deepEqual(nextSteps, [staysStep(file, byHand)]);
      assert.equal(generatedFile(tree, `${root}/${file}`), own);
      assert.deepEqual(changed(fresh, fileContents(tree)), [`${root}/${file}`]);
    }),
);

void test.each(
  [
    {
      what: 'in another form',
      schema: 'z.string().optional(),',
    },
    {
      what: 'over several lines',
      schema:
        'z\n    .url({\n      protocol: /^https?$/,\n    })\n    .optional(),',
    },
    { what: 'behind a name', schema: 'otlpUrl,' },
    { what: 'with a helper', schema: 'optionalUrl(),' },
    { what: 'with exactOptional', schema: 'z.url().exactOptional(),' },
    { what: 'with prefault', schema: "z.url().prefault('https://a.b')," },
    { what: 'with catch', schema: "z.url().catch('https://a.b')," },
    { what: 'with _default', schema: "z._default(z.url(), 'https://a.b')," },
    {
      what: 'with preprocess',
      schema: 'z.preprocess(orDefault, z.url()),',
    },
    {
      what: 'with a transform of its own',
      schema: "z.transform((url) => url ?? 'https://a.b'),",
    },
  ],
  ({ what, schema }) =>
    test(`an env.ts whose endpoint a person made optional ${what} stays, with the env files, logging.ts and instrumentation.ts, and each gets a step`, async () => {
      const tree = await before();
      replaceIn(tree, 'src/env.ts', [['z.url().optional(),', schema]]);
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
    }),
);

test('a backend with no env.ts keeps logging.ts and instrumentation.ts, with a step for each', async () => {
  const tree = await before();
  tree.delete(`${root}/src/env.ts`);
  const own = fileContents(tree);

  const { nextSteps } = await requireInBackends(tree);

  assert.deepEqual(nextSteps, unsetSteps);
  assert.deepEqual(changed(own, fileContents(tree)), [
    `${root}/src/testing/stack.ts`,
  ]);
});

test('an env.ts that requires the endpoint in one form and refuses it in another stays, with the env files, and its step names the headers of the pair', async () => {
  const tree = await before();
  replaceIn(tree, 'src/env.ts', [
    [
      'const parsed = env.safeParse(process.env);',
      `const pair = z.union([
  z.object({
    OTEL_EXPORTER_OTLP_ENDPOINT: z.url(),
    OTEL_EXPORTER_OTLP_HEADERS: z.string().min(1),
  }),
  z.object({
    OTEL_EXPORTER_OTLP_ENDPOINT: z.undefined().optional(),
    OTEL_EXPORTER_OTLP_HEADERS: z.undefined().optional(),
  }),
]);

const parsed = env.and(pair).safeParse(process.env);`,
    ],
    ['z.url().optional(),', 'z.url(),'],
  ]);
  for (const file of ['.env.example', '.env'])
    replaceIn(tree, file, [[collectorLine, '']]);
  const own = fileContents(tree);

  const { nextSteps } = await requireInBackends(tree);

  assert.deepEqual(nextSteps, [
    envStep(
      'http://telemetry-collector:4318',
      '. This env.ts also reads OTEL_EXPORTER_OTLP_HEADERS, so a file that gets the endpoint needs the headers of that collector beside it: an env.ts that takes the two as a pair refuses the endpoint alone',
    ),
    ...unsetSteps,
  ]);
  for (const file of ['src/env.ts', '.env.example', '.env'])
    assert.equal(
      generatedFile(tree, `${root}/${file}`),
      own.get(`${root}/${file}`),
    );
});

void test.each(
  [
    {
      what: 'no OTLP drain and no instrumentation.ts',
      hasInstrumentation: false,
      hasDrain: false,
      lacks:
        'sends nothing to the collector, because src/logging.ts has no createOTLPDrain and src/instrumentation.ts is missing. By hand: send the logs with createOTLPDrain in src/logging.ts and start the OpenTelemetry SDK in src/instrumentation.ts',
    },
    {
      what: 'no instrumentation.ts',
      hasInstrumentation: false,
      hasDrain: true,
      lacks:
        'sends no spans and no metrics, because src/instrumentation.ts is missing. By hand: start the OpenTelemetry SDK in src/instrumentation.ts',
    },
    {
      what: 'no OTLP drain',
      hasInstrumentation: true,
      hasDrain: false,
      lacks:
        'sends no logs, because src/logging.ts has no createOTLPDrain. By hand: send the logs with createOTLPDrain in src/logging.ts',
    },
  ],
  ({ what, hasInstrumentation, hasDrain, lacks }) =>
    test(`a backend with ${what} gets one step for it, when env.ts moves, when it required the endpoint before and when it stays`, async () => {
      const tree = await before();
      if (!hasInstrumentation) tree.delete(`${root}/src/instrumentation.ts`);
      if (!hasDrain)
        tree.write(
          `${root}/src/logging.ts`,
          "export { log } from 'evlog';\nexport async function flushLogs() {}\n",
        );

      const moves = await requireInBackends(tree);
      const required = await requireInBackends(tree);
      replaceIn(tree, 'src/env.ts', [
        [
          '  OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }),\n',
          '',
        ],
      ]);
      const stays = await requireInBackends(tree);

      const step = `${name}: ${root} ${lacks}`;
      assert.deepEqual(moves.nextSteps, [step]);
      assert.deepEqual(required.nextSteps, [step]);
      assert.deepEqual(stays.nextSteps, [
        step,
        envStep('http://telemetry-collector:4318'),
      ]);
    }),
);

void test.each(
  [
    "z.string().startsWith('https:'),",
    "z\n    .url({ protocol: /^https$/ })\n    .refine((url) => url.endsWith('/')),",
  ],
  (schema) =>
    test(`a file that a person moved by hand gets no step, with the schema ${JSON.stringify(schema)}`, async () => {
      const tree = await today();
      replaceIn(tree, 'src/env.ts', [
        [
          '  // The OTLP collector of the logs, the spans and the metrics.\n  OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }),\n',
          `  OTEL_EXPORTER_OTLP_ENDPOINT: ${schema}\n`,
        ],
      ]);
      const own = fileContents(tree);

      const { nextSteps } = await requireInBackends(tree);

      assert.deepEqual(nextSteps, []);
      assert.deepEqual(fileContents(tree), own);
    }),
);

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

void test.each(['', '""', ' # the collector'], (blank) =>
  test(`an endpoint with the empty value ${JSON.stringify(blank)} in .env.example is no collector: it and a .env with no line get the one of compose.yml`, async () => {
    const tree = await before();
    replaceIn(tree, '.env', [[collectorLine, '']]);
    replaceIn(tree, '.env.example', [
      [collectorLine, `OTEL_EXPORTER_OTLP_ENDPOINT=${blank}\n`],
    ]);

    const { nextSteps } = await requireInBackends(tree);
    const second = await requireInBackends(tree);

    for (const file of ['.env.example', '.env'])
      assert.deepEqual(
        generatedFile(tree, `${root}/${file}`).match(
          /^OTEL_EXPORTER_OTLP_ENDPOINT=.*\n/gm,
        ),
        [collectorLine],
      );
    assert.deepEqual(nextSteps, [
      addedStep(
        `${root}/.env.example and ${root}/.env get`,
        'http://telemetry-collector:4318',
      ),
    ]);
    assert.deepEqual(second.nextSteps, []);
  }),
);

test('a clone with no .env gets none', async () => {
  const tree = await before();
  tree.delete(`${root}/.env`);

  const { nextSteps } = await requireInBackends(tree);

  assert.ok(!tree.exists(`${root}/.env`));
  assert.deepEqual(nextSteps, []);
});

test('a backend of 0.8.815, older than the telemetry, that serves on the machine ends with the source of a fresh one and an address of the machine', async () => {
  const tree = await today();
  removeOpentelemetry(tree);

  await startBackendsWithOpentelemetry(tree);
  await sendBackendLogsOverOtlp(tree);
  await sendCompactLogs(tree);
  await sendRuntimeMetrics(tree);
  const { nextSteps } = await requireInBackends(tree);

  const sources = (backend: Tree) =>
    ['src/logging.ts', 'src/instrumentation.ts'].map((file) =>
      generatedFile(backend, `${root}/${file}`),
    );
  assert.deepEqual(sources(tree), sources(await today()));
  assert.match(
    generatedFile(tree, `${root}/src/env.ts`),
    /^ {2}OTEL_EXPORTER_OTLP_ENDPOINT: z\.url\(\{ protocol: \/\^https\?\$\/ \}\),$/m,
  );
  assert.deepEqual(
    ['.env.example', '.env'].map(
      (file) =>
        /^# .*, required\.\nOTEL_EXPORTER_OTLP_ENDPOINT=(.*)$/m.exec(
          generatedFile(tree, `${root}/${file}`),
        )?.[1],
    ),
    ['http://127.0.0.1:4318', 'http://127.0.0.1:4318'],
  );
  assert.deepEqual(nextSteps, [
    addedStep(
      `${root}/.env.example and ${root}/.env get`,
      'http://127.0.0.1:4318',
    ),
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

test('a test file that gives the endpoint to a harness of a person, which takes it, gets no step', async () => {
  const tree = await before();
  tree.write(
    `${root}/src/testing/stack.ts`,
    `export function startServer(
  t: TestContext,
  options: { variables?: { OTEL_EXPORTER_OTLP_ENDPOINT?: string } },
) {}
`,
  );
  tree.write(
    `${root}/src/stop.test.ts`,
    `await startServer(t, {
  variables: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2' },
});
`,
  );

  const { nextSteps } = await requireInBackends(tree);

  assert.deepEqual(nextSteps, []);
});
