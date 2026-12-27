import assert from 'node:assert/strict';

import { type Tree, parseJson, updateJson } from '@nx/devkit';
import { parse } from 'yaml';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import type { GeneratedManifest } from '../../testing/generated-json.ts';
import { generatedFile, generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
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

interface Service {
  build?: { dockerfile: string };
  image: string;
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
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  const run = await new Command(
    'docker',
    ['compose', 'config', '--format', 'json'],
    {
      cwd: folder.path,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...shell },
      clock: globalThis,
    },
  ).run({ signal });
  assert.equal(run.exitCode, 0, run.stderr);
  return parseJson<{ services: Record<string, Service> }>(run.stdout).services;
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

  assert.deepEqual(Object.keys(services).toSorted(), ['backend', 'database']);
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

test('with images of a registry the backend and the migrations take the URL of the env file, and nothing is built', async (t) => {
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
CONNECTION_STRING=${url}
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
  }
  assert.equal(services['migrate']?.image, 'ghcr.io/acme/migrate:1');
  assert.equal(
    services['database']?.environment['POSTGRES_PASSWORD'],
    'secret',
  );
  assert.deepEqual(services['backend']?.depends_on, {
    database: { condition: 'service_healthy', required: false },
    migrate: { condition: 'service_completed_successfully', required: false },
  });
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
  assert.match(
    compose,
    /- 127\.0\.0\.1:\$\{EVIDENCE_PORT:-0\}:\d+\n {4}depends_on:\n {6}database:\n {8}condition: service_healthy\n {8}required: false\n\n/,
  );
  assert.match(
    compose,
    /CONNECTION_STRING: postgresql:\/\/postgres:postgres@database:5432\/evidence$/m,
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
          /environment:\n {6}NODE_ENV: production\n.*\n.*\n/,
          'environment:\n      - NODE_ENV=production\n',
        ),
    },
    {
      change: 'depends_on as a list',
      make: (compose: string) =>
        compose.replace(
          '\n\n  # Part of backend while BACKEND_IMAGE is empty',
          '\n    depends_on: [redis]\n\n  # Part of backend while BACKEND_IMAGE is empty',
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

      assert.ok(generatedFile(tree, 'compose.yml').startsWith(own.trimEnd()));
      assert.match(
        warn.flat().join('\n'),
        /^compose\.yml has no service backend as node-app writes it for apps\/backend, so .* By hand: give the service these keys: \{"backend":\{"depends_on":.*"backend-build":\{"environment":\{"CONNECTION_STRING":"postgresql:\/\/postgres:postgres@database:5432\/acme"\}\}\}$/m,
      );
    }),
);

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
  assert.match(compose, /^ {4}depends_on:\n {6}database:$/m);
});
