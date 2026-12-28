import assert from 'node:assert/strict';

import { type Tree, parseJson, updateJson } from '@nx/devkit';
import { parse } from 'yaml';

import { test } from '@zukhruf/parameterized-test';

import { readComposeConfig } from '../../testing/compose-config.ts';
import {
  type GeneratedManifest,
  readManifest,
} from '../../testing/generated-json.ts';
import { generatedFile, generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import { asRecord } from '../compose.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import prismaGenerator from './generator.ts';

const backend = 'apps/backend';

async function wiredTree(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend,
    port: 5435,
  });
  return tree;
}

const servicesIn = (compose: string) =>
  asRecord(asRecord(parse(compose))?.['services']) ?? {};

interface Service {
  build?: { dockerfile: string };
  image: string;
  pull_policy?: string;
  logging?: unknown;
  environment: Record<string, string | null>;
  depends_on?: Record<string, { condition: string; required: boolean }>;
  ports?: { host_ip: string; published: string }[];
}

/** The services that Docker Compose starts from the files, with `shell` as the variables of its shell. */
async function startedServices(
  files: Record<string, string>,
  shell: Record<string, string>,
  signal: AbortSignal,
): Promise<Record<string, Service>> {
  const { json } = await readComposeConfig(files, signal, shell);
  return parseJson<{ services: Record<string, Service> }>(json).services;
}

test('on a laptop the backend reaches the database by its name, although its .env and the shell of an Nx task have the address of this machine', async (t) => {
  const tree = await wiredTree();
  const appEnv = generatedFile(tree, `${backend}/.env`);
  const address = 'postgresql://postgres:postgres@127.0.0.1:5435/acme';
  assert.ok(appEnv.includes(`CONNECTION_STRING=${address}\n`));

  const services = await startedServices(
    {
      'compose.yml': generatedFile(tree, 'compose.yml'),
      '.env': generatedFile(tree, '.env'),
      [`${backend}/.env`]: appEnv,
    },
    { CONNECTION_STRING: address },
    t.signal,
  );

  assert.deepEqual(Object.keys(services).toSorted(), [
    'backend',
    'database',
    'telemetry-clickhouse',
    'telemetry-collector',
    'telemetry-mcp',
  ]);
  assert.equal(
    services['backend']?.environment['CONNECTION_STRING'],
    'postgresql://postgres:postgres@database:5432/acme',
  );
  assert.deepEqual(services['backend'].depends_on?.['database'], {
    condition: 'service_healthy',
    required: false,
  });
  assert.partialDeepStrictEqual(services['database']?.ports, [
    { host_ip: '127.0.0.1', published: '5435' },
  ]);
});

test('with images of a registry the backend and the migrations reach the database with its password, whatever URL the env file has, and nothing is built', async (t) => {
  const tree = await wiredTree();
  const url = 'postgresql://postgres:secret@database:5432/acme';

  const services = await startedServices(
    {
      'compose.yml': generatedFile(tree, 'compose.yml'),
      '.env': `COMPOSE_PROFILES=backend,database,migrate
BACKEND_IMAGE=ghcr.io/acme/backend:1
MIGRATE_IMAGE=ghcr.io/acme/migrate:1
BACKEND_ENV_FILE=.env
POSTGRES_PASSWORD=secret
CONNECTION_STRING=postgresql://acme:secret@postgres:5432/acme
`,
    },
    {},
    t.signal,
  );

  assert.deepEqual(Object.keys(services).toSorted(), [
    'backend',
    'database',
    'migrate',
  ]);
  for (const name of ['backend', 'migrate']) {
    assert.equal(services[name]?.environment['CONNECTION_STRING'], url, name);
    assert.equal(services[name].build, undefined, name);
    assert.equal(services[name].pull_policy, 'always', name);
  }
  for (const name of ['backend', 'migrate', 'database']) {
    assert.deepEqual(
      services[name]?.logging,
      {
        driver: 'json-file',
        options: { 'max-file': '3', 'max-size': '10m' },
      },
      name,
    );
  }
  assert.equal(services['migrate']?.image, 'ghcr.io/acme/migrate:1');
  assert.equal(
    services['database']?.environment['POSTGRES_PASSWORD'],
    'secret',
  );
  assert.partialDeepStrictEqual(services['backend']?.depends_on, {
    database: { condition: 'service_healthy', required: false },
    migrate: { condition: 'service_completed_successfully', required: false },
  });
});

test('a test that builds the backend from the source gives it the database of a shared server', async (t) => {
  const tree = await wiredTree();
  const url = 'postgresql://postgres:postgres@172.17.0.1:49153/clone';

  const services = await startedServices(
    {
      'compose.yml': generatedFile(tree, 'compose.yml'),
      '.env': 'COMPOSE_PROFILES=backend\n',
    },
    { BACKEND_CONNECTION_STRING: url },
    t.signal,
  );

  assert.deepEqual(Object.keys(services), ['backend']);
  assert.ok(services['backend']?.build);
  assert.equal(services['backend'].environment['CONNECTION_STRING'], url);
});

test('production can require that the migrations end well before the backend starts', async (t) => {
  const tree = await wiredTree();

  const { backend } = await startedServices(
    {
      'compose.yml': generatedFile(tree, 'compose.yml'),
      '.env': 'COMPOSE_PROFILES=backend,migrate\nMIGRATE_REQUIRED=true\n',
    },
    {},
    t.signal,
  );

  assert.deepEqual(backend?.depends_on?.['migrate'], {
    condition: 'service_completed_successfully',
    required: true,
  });
});

test('up of the db package publishes the port of its own URL, also when no root env file names one', async (t) => {
  const tree = await wiredTree();
  const { up } = readManifest(tree, 'packages/db/package.json').nx.targets;
  const { env } = asRecord(asRecord(up)?.['options']) ?? {};
  const shell = Object.fromEntries(
    Object.entries(asRecord(env) ?? {}).map(([key, value]) => [
      key,
      String(value),
    ]),
  );
  const run = { ...shell, COMPOSE_PROFILES: 'database' };
  const compose = generatedFile(tree, 'compose.yml');

  const clone = await startedServices(
    { 'compose.yml': compose },
    run,
    t.signal,
  );
  const other = await startedServices(
    { 'compose.yml': compose, '.env': 'DATABASE_PORT=5999\n' },
    run,
    t.signal,
  );

  assert.equal(
    shell['CONNECTION_STRING'],
    'postgresql://postgres:postgres@127.0.0.1:5435/acme',
  );
  assert.equal(clone['database']?.ports?.[0]?.published, '5435');
  assert.equal(other['database']?.ports?.[0]?.published, '5435');
});

test('the warning of a refused --bundler switch has the keys of prisma, and says to keep the ones of a person', async () => {
  const tree = await wiredTree();
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replace(
      '      HOST: 0.0.0.0\n',
      '      HOST: 0.0.0.0\n      FOO: bar\n',
    ),
  );

  const { warn } = await captureLogs(() =>
    nodeAppGenerator(tree, { directory: backend, bundler: 'none' }),
  );

  assert.match(
    warn.flat().join('\n'),
    /keep the keys that are your own: \{"backend":\{.*"depends_on":\{.*"database":.*"backend-build":\{.*"CONNECTION_STRING":"\$\{BACKEND_CONNECTION_STRING:-/,
  );
});

test('with no image the migrations run from the Dockerfile of the db package, against the database of the stack', async (t) => {
  const tree = await wiredTree();

  const { migrate } = await startedServices(
    {
      'compose.yml': generatedFile(tree, 'compose.yml'),
      '.env': 'COMPOSE_PROFILES=migrate\n',
    },
    {},
    t.signal,
  );

  assert.equal(migrate?.build?.dockerfile, 'packages/db/Dockerfile.migration');
  assert.equal(
    migrate.environment['CONNECTION_STRING'],
    'postgresql://postgres:postgres@database:5432/acme',
  );
});

test('the backend of a second db package waits for the database only, because the service migrate is of the first', async () => {
  const tree = await wiredTree();
  await nodeAppGenerator(tree, { directory: 'apps/evidence' });

  const { info } = await captureLogs(() =>
    prismaGenerator(tree, {
      directory: 'packages/evidence-db',
      backend: 'apps/evidence',
      database: 'evidence',
    }),
  );

  const compose = generatedFile(tree, 'compose.yml');
  const waits = asRecord(
    asRecord(servicesIn(compose)['evidence'])?.['depends_on'],
  );
  assert.deepEqual(waits?.['database'], {
    condition: 'service_healthy',
    required: false,
  });
  assert.equal(waits['migrate'], undefined);
  assert.match(
    compose,
    /CONNECTION_STRING: \$\{EVIDENCE_CONNECTION_STRING:-postgresql:\/\/postgres:\$\{POSTGRES_PASSWORD:-postgres\}@database:5432\/evidence\}$/m,
  );
  assert.match(
    info.flat().join('\n'),
    /^The service migrate of compose\.yml is there and builds packages\/db\/Dockerfile\.migration, so packages\/evidence-db gets none\./m,
  );
});

test('a backend whose database is on another host keeps the URL of its .env in the container', async () => {
  const tree = await wiredTree();
  await nodeAppGenerator(tree, { directory: 'apps/remote' });
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.up = {
        command: 'prisma migrate deploy',
        options: {
          env: { CONNECTION_STRING: 'postgresql://app:pw@db.internal/acme' },
        },
      };
      return manifest;
    },
  );
  const compose = generatedFile(tree, 'compose.yml');

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/remote',
  });

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
});

test('a switch of --bundler keeps what the service needs for the database', async () => {
  const tree = await wiredTree();
  const expected = generatorTree();
  await nodeAppGenerator(expected, { directory: backend, bundler: 'none' });
  await prismaGenerator(expected, {
    directory: 'packages/db',
    backend,
    port: 5435,
  });

  const { warn } = await captureLogs(() =>
    nodeAppGenerator(tree, { directory: backend, bundler: 'none' }),
  );

  assert.deepEqual(
    parse(generatedFile(tree, 'compose.yml')),
    parse(generatedFile(expected, 'compose.yml')),
  );
  assert.deepEqual(warn, []);
});

void test.each(
  [
    {
      change: 'an environment that is a list',
      make: (compose: string) =>
        compose.replace(
          /environment:\n {6}NODE_COMPILE_CACHE: .*\n(?: {6}.*\n)+/,
          'environment:\n      - NODE_ENV=production\n',
        ),
    },
    {
      change: 'depends_on as a list',
      make: (compose: string) =>
        compose.replace(
          / {4}depends_on:\n(?: {6}.*\n)+/,
          '    depends_on: [redis]\n',
        ),
    },
    {
      change: 'no part that a laptop builds',
      make: () =>
        `services:\n  backend:\n    build:\n      context: .\n      dockerfile: ${backend}/Dockerfile\n`,
    },
  ],
  ({ change, make }) =>
    test(`a service of the backend with ${change} stays, and a warning has the keys that it needs`, async () => {
      const tree = generatorTree();
      await nodeAppGenerator(tree, { directory: backend });
      const own = make(generatedFile(tree, 'compose.yml'));
      tree.write('compose.yml', own);

      const { warn } = await captureLogs(() =>
        prismaGenerator(tree, { directory: 'packages/db', backend }),
      );

      assert.partialDeepStrictEqual(
        servicesIn(generatedFile(tree, 'compose.yml')),
        servicesIn(own),
      );
      assert.match(
        warn.flat().join('\n'),
        /^compose\.yml has no service backend as node-app writes it for apps\/backend, so .* By hand: give the service these keys: \{"backend":\{"depends_on":.*"backend-build":\{"environment":\{"CONNECTION_STRING":"(.*)"\}\},"backend-build-off":\{"environment":\{"CONNECTION_STRING":"\1"\}\}\}$/m,
      );
    }),
);

void test.each(
  [
    { shell: {}, password: 'postgres' },
    { shell: { BACKEND_IMAGE: 'app', MIGRATE_IMAGE: 'job' }, password: 'pw1' },
    { shell: {}, password: 'pw1' },
  ],
  ({ shell, password }) =>
    test(`the containers of ${JSON.stringify(shell)} reach the database with the password ${password}`, async (t) => {
      const tree = await wiredTree();

      const services = await startedServices(
        {
          'compose.yml': generatedFile(tree, 'compose.yml'),
          '.env': 'COMPOSE_PROFILES=backend,database,migrate\n',
        },
        {
          ...shell,
          ...(password === 'pw1' ? { POSTGRES_PASSWORD: 'pw1' } : {}),
        },
        t.signal,
      );

      const url = `postgresql://postgres:${password}@database:5432/acme`;
      assert.equal(services['backend']?.environment['CONNECTION_STRING'], url);
      assert.equal(services['migrate']?.environment['CONNECTION_STRING'], url);
      assert.equal(
        services['database']?.environment['POSTGRES_PASSWORD'],
        password,
      );
    }),
);

test('the URL of the stack keeps a user, a password with a $ and the query of the URL of the db package', async (t) => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  await prismaGenerator(tree, { directory: 'packages/db' });
  tree.write(
    'packages/db/package.json',
    generatedFile(tree, 'packages/db/package.json').replaceAll(
      /postgresql:[^"]*/g,
      'postgresql://app:p$$ss@127.0.0.1:5432/acme?schema=ours',
    ),
  );
  await prismaGenerator(tree, { directory: 'packages/db', backend });

  const services = await startedServices(
    {
      'compose.yml': generatedFile(tree, 'compose.yml'),
      '.env': 'COMPOSE_PROFILES=backend\n',
    },
    {},
    t.signal,
  );

  assert.equal(
    services['backend']?.environment['CONNECTION_STRING'],
    'postgresql://app:p%24ss@database:5432/acme?schema=ours',
  );
});

test('a CONNECTION_STRING that a person gave the service stays', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replace(
      '      NODE_ENV: production\n',
      '      NODE_ENV: production\n      CONNECTION_STRING: ours # by hand\n',
    ),
  );

  await prismaGenerator(tree, { directory: 'packages/db', backend });

  const compose = generatedFile(tree, 'compose.yml');
  assert.match(compose, /^ {6}CONNECTION_STRING: ours # by hand$/m);
  assert.match(compose, /^ {6}database:\n {8}condition: service_healthy$/m);
});
