import assert from 'node:assert/strict';

import { parseJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import { captureLogs } from '../../../testing/logger.ts';
import nodeAppGenerator from '../generator.ts';

const service = `  # @zukhruf/nx:node-app adds this service when it is missing, and keeps the one that is here.
  backend:
    profiles:
      - backend
    image: \${BACKEND_IMAGE:-acme-backend}
    build:
      context: .
      dockerfile: apps/backend/Dockerfile
      args:
        BUILD_SHA: \${BUILD_SHA:-local}
    env_file:
      - path: \${BACKEND_ENV_FILE:-apps/backend/.env}
        required: false
    environment:
      HOST: 0.0.0.0
      PORT: 3000
    ports:
      - 127.0.0.1:\${BACKEND_PORT:-0}:3000
`;

test('a new app gets its service in a new compose.yml, and a second run changes nothing', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const written = fileContents(tree);
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(generatedFile(tree, 'compose.yml'), `services:\n${service}`);
  assert.deepEqual(fileContents(tree), written);
});

test('a second app gets a service with its own port and variables beside the first', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  await nodeAppGenerator(tree, { directory: 'apps/mail-worker', port: 4000 });

  const compose = generatedFile(tree, 'compose.yml');
  assert.ok(compose.startsWith(`services:\n${service}`));
  assert.match(compose, /^ {2}mail-worker:$/m);
  assert.match(compose, /image: \$\{MAIL_WORKER_IMAGE:-acme-mail-worker\}$/m);
  assert.match(compose, /- 127\.0\.0\.1:\$\{MAIL_WORKER_PORT:-0\}:4000$/m);
  assert.match(
    compose,
    /- path: \$\{MAIL_WORKER_ENV_FILE:-apps\/mail-worker\/\.env\}$/m,
  );
  assert.match(compose, /^ {6}PORT: 4000$/m);
});

test('a compose.yml that a person wrote gets the service, and keeps its services, keys and comments', async () => {
  const tree = generatorTree();
  const own = `# Our stack.
name: ours

services:
  # The warehouse, which no generator knows.
  warehouse:
    image: 'mcr.microsoft.com/mssql/server:2025-latest' # the newest
    profiles: [warehouse]
    environment:
      ACCEPT_EULA: 'Y'

`;
  const volumes = `# Kept between runs.
volumes:
  warehouse: {}
`;
  tree.write('compose.yml', own + volumes);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const written = generatedFile(tree, 'compose.yml');
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(written, `${own}${service}\n${volumes}`);
  assert.equal(generatedFile(tree, 'compose.yml'), written);
});

test('the service of the app that a person edited stays', async () => {
  const tree = generatorTree();
  const edited = `services:
  backend: # ours
    image: ghcr.io/acme/backend
    restart: unless-stopped
`;
  tree.write('compose.yml', edited);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(generatedFile(tree, 'compose.yml'), edited);
});

/** A workspace whose compose.yml has the service `api` with this build, and what node-app of `services/api` warns. */
async function warningsBeside(
  build: string,
): Promise<{ warnings: unknown[]; compose: string; own: string }> {
  const tree = generatorTree();
  const own = `services:\n  api:\n    image: ours\n${build}`;
  tree.write('compose.yml', own);
  const { warn } = await captureLogs(() =>
    nodeAppGenerator(tree, { directory: 'services/api' }),
  );
  return {
    warnings: warn
      .flat()
      .filter((text) => String(text).includes('compose.yml')),
    compose: generatedFile(tree, 'compose.yml'),
    own,
  };
}

void test.each(
  [
    [
      '    build: { context: ., dockerfile: apps/api/Dockerfile }\n',
      'apps/api/Dockerfile',
    ],
    ['    build: ./apps/api\n', 'apps/api/Dockerfile'],
    [
      '    build: { context: apps/api, dockerfile: Dockerfile.dev }\n',
      'apps/api/Dockerfile.dev',
    ],
  ] as const,
  ([build, dockerfile]) =>
    test(`an app whose service name another app has gets a warning beside ${build.trim()}`, async () => {
      const { warnings, compose, own } = await warningsBeside(build);

      assert.equal(compose, own);
      assert.deepEqual(warnings, [
        `services/api gets no service in compose.yml: the service api is there and builds ${dockerfile}, not services/api/Dockerfile. Add a service of another name by hand.`,
      ]);
    }),
);

void test.each(
  [
    '',
    '    build: { context: ., dockerfile: services/api/Dockerfile }\n',
    '    build: ./services/api/\n',
    '    build: { context: services/api, dockerfile: Dockerfile.dev }\n',
    '    build: { context: ., dockerfile_inline: FROM scratch }\n',
    '    build: ${API_CONTEXT:-.}\n',
    '    build: https://github.com/acme/api.git\n',
  ],
  (build) =>
    test(`an app gets no warning beside its own service with ${JSON.stringify(build.trim())}`, async () => {
      const { warnings, compose, own } = await warningsBeside(build);

      assert.equal(compose, own);
      assert.deepEqual(warnings, []);
    }),
);

interface ComposeConfig {
  services?: Record<string, Record<string, unknown>>;
}

/** What Docker Compose reads from the compose.yml of a new app, beside these files. */
async function composeConfig(
  files: Record<string, string>,
  signal: AbortSignal,
): Promise<{ root: string; config: ComposeConfig }> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  return readConfig(
    { 'compose.yml': generatedFile(tree, 'compose.yml'), ...files },
    signal,
  );
}

async function readConfig(
  files: Record<string, string>,
  signal: AbortSignal,
): Promise<{ root: string; config: ComposeConfig }> {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  // Only these two, so a COMPOSE_PROFILES of the machine does not win over .env.
  const { PATH, HOME } = process.env;
  const run = await new Command(
    'docker',
    ['compose', 'config', '--format', 'json'],
    { cwd: folder.path, env: { PATH, HOME }, clock: globalThis },
  ).run({ signal });
  assert.equal(run.exitCode, 0, run.stderr);
  return {
    root: folder.path,
    config: parseJson<ComposeConfig>(run.stdout),
  };
}

test('Docker Compose builds the app on a free port when .env names its profile', async (t) => {
  const { root, config } = await composeConfig(
    { '.env': 'COMPOSE_PROFILES=backend\n' },
    t.signal,
  );

  const { backend } = config.services ?? {};
  assert.equal(backend?.['image'], 'acme-backend');
  assert.deepEqual(backend['build'], {
    context: root,
    dockerfile: 'apps/backend/Dockerfile',
    args: { BUILD_SHA: 'local' },
  });
  assert.deepEqual(backend['ports'], [
    {
      mode: 'ingress',
      host_ip: '127.0.0.1',
      target: 3000,
      published: '0',
      protocol: 'tcp',
    },
  ]);
});

// The .env of an app binds 127.0.0.1, which no published port reaches.
const bind = { HOST: '0.0.0.0', PORT: '3000' };

void test.each(
  [
    {
      name: 'the .env of the app by default, and none of the root .env',
      variables: '',
      environment: { ...bind, FROM: 'app' },
    },
    {
      name: 'the file that BACKEND_ENV_FILE names',
      variables: 'BACKEND_ENV_FILE=.env\n',
      environment: {
        ...bind,
        FROM: 'root',
        COMPOSE_PROFILES: 'backend',
        BACKEND_ENV_FILE: '.env',
      },
    },
    {
      name: 'no file when the one that BACKEND_ENV_FILE names is not there',
      variables: 'BACKEND_ENV_FILE=missing.env\n',
      environment: bind,
    },
  ],
  ({ name, variables, environment }) =>
    test(`Docker Compose gives the app the values of ${name}`, async (t) => {
      const { config } = await composeConfig(
        {
          '.env': `COMPOSE_PROFILES=backend\nFROM=root\n${variables}`,
          'apps/backend/.env': 'HOST=127.0.0.1\nPORT=9999\nFROM=app\n',
        },
        t.signal,
      );

      assert.deepEqual(
        config.services?.['backend']?.['environment'],
        environment,
      );
    }),
);

test('Docker Compose reads the services of a person as before the app was added', async (t) => {
  const own = `x-base: &base
  restart: always
  environment: &shared
    SHARED: yes
services:
  web:
    <<: *base
    image: x
    ports: !reset []
    environment: !override
      <<: *shared
      GUILD_ID: 123456789012345678
      ACCOUNT: 012345678901
      ZERO_PADDED: 0123
      SCIENTIFIC: 1e3
      HEX: 0x1F
      QUOTED: "0123"
      FLAG: true
      NOTHING: ~
    secrets:
      - source: key
        mode: 0440
secrets:
  key:
    file: ./key
`;
  const tree = generatorTree();
  tree.write('compose.yml', own);
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const before = await readConfig({ 'compose.yml': own }, t.signal);
  const after = await readConfig(
    {
      'compose.yml': generatedFile(tree, 'compose.yml'),
      '.env': 'COMPOSE_PROFILES=backend\n',
    },
    t.signal,
  );

  assert.deepEqual(
    after.config.services?.['web'],
    before.config.services?.['web'],
  );
  assert.deepEqual(after.config.services?.['backend']?.['environment'], bind);
});

test('Docker Compose accepts the file with no .env, and starts no service', async (t) => {
  const { config } = await composeConfig({}, t.signal);

  assert.deepEqual(config.services ?? {}, {});
});
