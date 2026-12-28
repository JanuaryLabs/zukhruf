import assert from 'node:assert/strict';
import { basename } from 'node:path';

import { parseJson } from '@nx/devkit';
import { parse } from 'yaml';

import { test } from '@zukhruf/parameterized-test';

import { readComposeConfig } from '../../../testing/compose-config.ts';
import { readManifest } from '../../../testing/generated-json.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import { captureLogs } from '../../../testing/logger.ts';
import { asRecord } from '../../compose.ts';
import nodeAppGenerator from '../generator.ts';

/** The service of an app of --bundler=esbuild, and its two parts. */
const service = `  # @zukhruf/nx:node-app adds this service when it is missing, and keeps the one that is here.
  backend:
    profiles:
      - backend
    extends:
      service: backend-build\${BACKEND_IMAGE:+-off}
    image: \${BACKEND_IMAGE:-\${COMPOSE_PROJECT_NAME}-backend\${BACKEND_WATCH:+-watch}}
    healthcheck:
      start_period: 60s
      start_interval: 250ms
    env_file:
      - path: \${BACKEND_ENV_FILE:-apps/backend/.env}
        required: false
    environment:
      HOST: 0.0.0.0
      PORT: 3000
    ports:
      - 127.0.0.1:\${BACKEND_PORT:-0}:3000
    depends_on:
      telemetry-collector:
        condition: service_healthy
        required: false
      telemetry-mcp:
        condition: service_started
        required: false

  # Part of backend while BACKEND_IMAGE is empty. It never starts by itself: put its profile in no .env.
  backend-build:
    profiles:
      - backend-build
    build:
      context: .
      dockerfile: apps/backend/Dockerfile
      args:
        BUILD_SHA: \${BUILD_SHA:-local}
      target: \${BACKEND_WATCH:+watch}
    environment:
      NODE_COMPILE_CACHE: \${BACKEND_WATCH:+/tmp/node-compile-cache}
      NODE_ENV: production
      NODE_NO_WARNINGS: '1'
      OTEL_LOG_LEVEL: \${OTEL_LOG_LEVEL:-warn}
    command: \${BACKEND_WATCH:+node --watch --import ./apps/backend/src/env.ts --import ./apps/backend/src/instrumentation.ts apps/backend/src/server.ts}
    develop:
      watch:
        - action: sync
          path: apps/backend/src
          target: /workspace/apps/backend/src
          initial_sync: true
        - action: rebuild
          path: apps/backend/package.json
        - action: rebuild
          path: package-lock.json

  # Part of backend while BACKEND_IMAGE names an image: with no build, up --build pulls it. Compose refuses a service with no image.
  backend-build-off:
    profiles:
      - backend-build-off
    image: \${BACKEND_IMAGE:-\${COMPOSE_PROJECT_NAME}-backend\${BACKEND_WATCH:+-watch}}
    pull_policy: always
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: 10m
        max-file: '3'
`;

/** The service of an app of --bundler=none, whose image has the source. */
const sourceService = service
  .replace('      target: ${BACKEND_WATCH:+watch}\n', '')
  .replace(/ {6}NODE_ENV: production\n.*\n.*\n/, '')
  .replaceAll('${BACKEND_WATCH:+-watch}', '')
  .replace('target: /workspace/', 'target: /app/');

const servicesIn = (compose: string) =>
  asRecord(asRecord(parse(compose))?.['services']) ?? {};

test('a new app gets its service in a new compose.yml, and a second run changes nothing', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const written = fileContents(tree);
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.ok(
    generatedFile(tree, 'compose.yml').startsWith(`services:\n${service}`),
  );
  assert.deepEqual(fileContents(tree), written);
});

test('the service of --bundler=none runs the source in the image itself', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });

  assert.ok(
    generatedFile(tree, 'compose.yml').startsWith(
      `services:\n${sourceService}`,
    ),
  );
});

test('a switch of --bundler gives the service the keys of the other one, and keeps the comments of a person', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const commented = (compose: string) =>
    [
      '    ports:\n',
      '    build:\n',
      '      args:\n',
      '        - action: rebuild\n          path: package-lock.json\n',
    ].reduce(
      (text, line, index) =>
        text.replace(
          line,
          `${line.slice(0, line.search(/\S/))}# Ours ${index}.\n${line}`,
        ),
      compose,
    );
  tree.write('compose.yml', commented(generatedFile(tree, 'compose.yml')));

  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });

  assert.ok(
    generatedFile(tree, 'compose.yml').startsWith(
      commented(`services:\n${sourceService}`),
    ),
  );
});

void test.each(
  [
    [
      'a key',
      (compose: string) =>
        compose.replace(
          '\n  # @zukhruf/nx:node-app adds this service when it is missing, and keeps the one that is here.\n  # Never',
          (next) => `    privileged: true\n${next}`,
        ),
    ],
    [
      'a comment in a key that goes',
      (compose: string) =>
        compose.replace('      NODE_ENV:', '      # Ours.\n      NODE_ENV:'),
    ],
    [
      'an anchor in a key that changes',
      (compose: string) =>
        compose
          .replace('    build:\n', '    build: &image\n')
          .replace('\nvolumes:\n', '\n  worker:\n    build: *image\n$&'),
    ],
  ] as const,
  ([change, make]) =>
    test(`a switch of --bundler keeps the service that has ${change} of a person, and warns with the keys that serve needs`, async () => {
      const tree = generatorTree();
      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      const own = make(generatedFile(tree, 'compose.yml'));
      tree.write('compose.yml', own);

      const { warn } = await captureLogs(() =>
        nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' }),
      );

      assert.equal(generatedFile(tree, 'compose.yml'), own);
      assert.match(
        warn.flat().join('\n'),
        /^The service backend in compose\.yml is not the one that node-app wrote, so it stays\. .*"backend-build":\{"profiles":\["backend-build"\],"build".*"target":"\/app\/apps\/backend\/src"/m,
      );
    }),
);

test('an app stops beside a service of a person that has the name of a part of its service', async () => {
  const tree = generatorTree();
  const own = 'services:\n  backend-build:\n    image: ours\n';
  tree.write('compose.yml', own);

  await assert.rejects(nodeAppGenerator(tree, { directory: 'apps/backend' }), {
    message:
      'compose.yml cannot get the service backend, because it has a service backend-build that node-app did not write. Add the service by hand.',
  });

  assert.equal(generatedFile(tree, 'compose.yml'), own);
});

test('a backend whose service name another node-app has gets a warning', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/api' });
  const compose = generatedFile(tree, 'compose.yml');

  const { warn } = await captureLogs(() =>
    nodeAppGenerator(tree, { directory: 'services/api' }),
  );

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
  assert.match(
    warn.flat().join('\n'),
    /^services\/api gets no service in compose\.yml: the service api is there and builds apps\/api\/Dockerfile/m,
  );
});

test('a second app gets a service with its own variables beside the first', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  await nodeAppGenerator(tree, { directory: 'apps/mail-worker' });

  const compose = generatedFile(tree, 'compose.yml');
  assert.ok(compose.startsWith(`services:\n${service}`));
  assert.match(compose, /^ {2}mail-worker:$/m);
  assert.match(
    compose,
    /image: \$\{MAIL_WORKER_IMAGE:-\$\{COMPOSE_PROJECT_NAME\}-mail-worker\$\{MAIL_WORKER_WATCH:\+-watch\}\}$/m,
  );
  assert.match(compose, /- 127\.0\.0\.1:\$\{MAIL_WORKER_PORT:-0\}:3000$/m);
  assert.match(
    compose,
    /- path: \$\{MAIL_WORKER_ENV_FILE:-apps\/mail-worker\/\.env\}$/m,
  );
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

  assert.ok(written.startsWith(`${own}${service}`));
  assert.ok(written.includes(`\n${volumes}  telemetry-clickhouse: {}\n`));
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

  const compose = generatedFile(tree, 'compose.yml');
  assert.deepEqual(
    servicesIn(compose)['backend'],
    servicesIn(edited)['backend'],
  );
  assert.match(compose, /^ {2}backend:\s+# ours$/m);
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

      assert.ok(compose.startsWith(own));
      assert.deepEqual(warnings, [
        `services/api gets no service in compose.yml: the service api is there and builds ${dockerfile}, not services/api/Dockerfile. Add a service of another name by hand. The serve target of services/api must name it too.`,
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

      assert.ok(compose.startsWith(own));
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

/** The name that Compose gives the project of a folder. */
const projectName = (root: string) =>
  basename(root)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');

async function readConfig(
  files: Record<string, string>,
  signal: AbortSignal,
): Promise<{ root: string; config: ComposeConfig }> {
  const { root, json } = await readComposeConfig(files, signal);
  return { root, config: parseJson<ComposeConfig>(json) };
}

test('Docker Compose builds the app on a free port when .env names its profile', async (t) => {
  const { root, config } = await composeConfig(
    { '.env': 'COMPOSE_PROFILES=backend\n' },
    t.signal,
  );

  const { backend } = config.services ?? {};
  assert.equal(backend?.['image'], `${projectName(root)}-backend`);
  assert.equal(backend['pull_policy'], undefined);
  assert.equal(backend['restart'], undefined);
  assert.equal(backend['logging'], undefined);
  assert.deepEqual(backend['build'], {
    context: root,
    dockerfile: 'apps/backend/Dockerfile',
    args: { BUILD_SHA: 'local' },
  });
  // Docker runs the CMD of the image for an empty command.
  assert.deepEqual(backend['command'], []);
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

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`Docker Compose reads from the generated .env of a laptop how to watch an app of --bundler=${bundler}`, async (t) => {
    const tree = generatorTree();
    await nodeAppGenerator(tree, {
      directory: 'apps/backend',
      port: 4100,
      bundler,
    });

    const { root, config } = await readConfig(
      {
        'compose.yml': generatedFile(tree, 'compose.yml'),
        '.env': generatedFile(tree, '.env'),
      },
      t.signal,
    );

    const { backend } = config.services ?? {};
    assert.equal(
      backend?.['image'],
      `${projectName(root)}-backend${bundler === 'esbuild' ? '-watch' : ''}`,
    );
    assert.deepEqual(backend['command'], [
      'node',
      '--watch',
      '--import',
      './apps/backend/src/env.ts',
      '--import',
      './apps/backend/src/instrumentation.ts',
      'apps/backend/src/server.ts',
    ]);
    assert.equal(
      asRecord(backend['environment'])?.['NODE_COMPILE_CACHE'],
      '/tmp/node-compile-cache',
    );
    assert.deepEqual(backend['build'], {
      context: root,
      dockerfile: 'apps/backend/Dockerfile',
      args: { BUILD_SHA: 'local' },
      ...(bundler === 'esbuild' ? { target: 'watch' } : {}),
    });
    assert.deepEqual(backend['ports'], [
      {
        mode: 'ingress',
        host_ip: '127.0.0.1',
        target: 3000,
        published: '4100',
        protocol: 'tcp',
      },
    ]);
  }),
);

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`with --bundler=${bundler}, the target before serve pulls the one image that the Dockerfile takes from a registry`, async () => {
    const tree = generatorTree();
    await nodeAppGenerator(tree, { directory: 'apps/backend', bundler });

    const dockerfile = generatedFile(tree, 'apps/backend/Dockerfile');
    const stages = new Set(
      [...dockerfile.matchAll(/ AS (\S+)$/gm)].map(([, stage]) => stage),
    );
    const images = [
      ...dockerfile.matchAll(/^(?:FROM |ARG \w+=)([^\s$]+)/gm),
    ].flatMap(([, image = '']) => (stages.has(image) ? [] : [image]));
    const { targets } = readManifest(tree, 'apps/backend/package.json').nx;
    const [, pulled] =
      /^docker pull (\S+) \|\| echo /.exec(
        targets['pull-base-image'].command,
      ) ?? [];
    assert.deepEqual([...new Set(images)], [pulled]);
  }),
);

void test.each(['', 'BACKEND_WATCH=true\n'], (watch) =>
  test(`Docker Compose has only the image of a registry when .env names one${watch && ', also with the switch of a laptop'}`, async (t) => {
    const { config } = await composeConfig(
      {
        '.env': `COMPOSE_PROFILES=backend\nBACKEND_IMAGE=ghcr.io/acme/backend:1\n${watch}`,
      },
      t.signal,
    );

    assert.deepEqual(Object.keys(config.services ?? {}), ['backend']);
    const { backend = {} } = config.services ?? {};
    assert.equal(backend['image'], 'ghcr.io/acme/backend:1');
    assert.equal(backend['build'], undefined);
    assert.equal(backend['develop'], undefined);
    assert.equal(backend['pull_policy'], 'always');
    assert.equal(backend['restart'], 'unless-stopped');
    assert.deepEqual(backend['logging'], {
      driver: 'json-file',
      options: { 'max-file': '3', 'max-size': '10m' },
    });
    // Docker runs the CMD of the image.
    assert.equal(backend['command'], null);
    assert.equal(
      asRecord(backend['environment'])?.['NODE_COMPILE_CACHE'],
      undefined,
    );
  }),
);

// The .env of an app binds 127.0.0.1, which no published port reaches.
const bind = {
  HOST: '0.0.0.0',
  PORT: '3000',
  NODE_ENV: 'production',
  NODE_NO_WARNINGS: '1',
  OTEL_LOG_LEVEL: 'warn',
  // Node keeps no cache for an empty value.
  NODE_COMPILE_CACHE: '',
};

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
          // Nx loads it into its tasks, and Compose does not give it to the server.
          'apps/backend/.env.serve': 'FROM=serve\n',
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
