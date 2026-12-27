import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  changes,
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

const files = ['.env.example', '.env'];

const common = `# The switches of compose.yml on a laptop. Copy to \`.env\` (gitignored), which
# Docker Compose reads. The settings of an app are in the \`.env\` of the app.
COMPOSE_PROFILES=backend,telemetry
BACKEND_PORT=8080
# Any value, also false, runs the source and restarts it at each save.
BACKEND_WATCH=true
TELEMETRY_MCP_PORT=28766
`;

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`a workspace with no root .env gets the switches of an app of --bundler=${bundler} in both files`, async () => {
    const tree = generatorTree();

    await nodeAppGenerator(tree, {
      directory: 'apps/backend',
      port: 8080,
      bundler,
    });

    for (const path of files)
      assert.equal(generatedFile(tree, path), common, path);
  }),
);

test('a second app adds its switches and its profile beside those of the first', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, {
    directory: 'apps/backend',
    port: 8080,
    bundler: 'none',
  });

  await nodeAppGenerator(tree, {
    directory: 'apps/mail-worker',
    port: 4000,
    bundler: 'none',
  });

  for (const path of files)
    assert.equal(
      generatedFile(tree, path),
      `${common.replace('=backend,telemetry\n', '=backend,telemetry,mail-worker\n')}MAIL_WORKER_PORT=4000
MAIL_WORKER_WATCH=true
`,
      path,
    );
});

void test.each(
  [
    [
      'COMPOSE_PROFILES=database',
      'COMPOSE_PROFILES=database,backend,telemetry',
    ],
    [
      'COMPOSE_PROFILES="database, mail" # ours',
      'COMPOSE_PROFILES="database, mail,backend,telemetry" # ours',
    ],
    [
      'COMPOSE_PROFILES=database # ours',
      'COMPOSE_PROFILES=database,backend,telemetry # ours',
    ],
    ['COMPOSE_PROFILES=', 'COMPOSE_PROFILES=backend,telemetry'],
    [
      'COMPOSE_PROFILES=backend,telemetry,database',
      'COMPOSE_PROFILES=backend,telemetry,database',
    ],
    ['COMPOSE_PROFILES=*', 'COMPOSE_PROFILES=*'],
    ['COMPOSE_PROFILES= # none', 'COMPOSE_PROFILES=backend,telemetry # none'],
    [
      'export COMPOSE_PROFILES=database',
      'export COMPOSE_PROFILES=database,backend,telemetry',
    ],
    [
      'COMPOSE_PROFILES = database',
      'COMPOSE_PROFILES = database,backend,telemetry',
    ],
    [
      'COMPOSE_PROFILES: "database"',
      'COMPOSE_PROFILES: "database,backend,telemetry"',
    ],
    [
      '  COMPOSE_PROFILES=database',
      '  COMPOSE_PROFILES=database,backend,telemetry',
    ],
    [
      'COMPOSE_PROFILES=mail\nCOMPOSE_PROFILES=database',
      'COMPOSE_PROFILES=mail\nCOMPOSE_PROFILES=database,backend,telemetry',
    ],
    ['TOKEN=1', 'TOKEN=1\nCOMPOSE_PROFILES=backend,telemetry'],
  ] as const,
  ([own, expected]) =>
    test(`a root .env with ${own} gets what it lacks and keeps its values`, async () => {
      const tree = generatorTree();
      const mine = `BACKEND_PORT=9999\nBACKEND_WATCH=\n${own}\n`;
      tree.write('.env', mine);

      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      const first = generatedFile(tree, '.env');
      await nodeAppGenerator(tree, { directory: 'apps/backend' });

      assert.equal(
        first,
        `BACKEND_PORT=9999\nBACKEND_WATCH=\n${expected}\nTELEMETRY_MCP_PORT=28766\n`,
      );
      assert.equal(generatedFile(tree, '.env'), first);
    }),
);

void test.each(
  [
    'export BACKEND_PORT=9999\nexport BACKEND_WATCH=\n',
    'BACKEND_PORT = 9999\nBACKEND_WATCH =\n',
    'BACKEND_PORT: 9999\nBACKEND_WATCH:\n',
    '  BACKEND_PORT=9999\n\tBACKEND_WATCH=\n',
    '\uFEFFBACKEND_PORT=9999\nBACKEND_WATCH=\n',
  ],
  (own) =>
    test(`the values of a root .env with ${JSON.stringify(own)} stay the ones that Compose reads`, async () => {
      const tree = generatorTree();
      tree.write('.env', own);

      await nodeAppGenerator(tree, { directory: 'apps/backend' });

      assert.equal(
        generatedFile(tree, '.env'),
        `${own}COMPOSE_PROFILES=backend,telemetry\nTELEMETRY_MCP_PORT=28766\n`,
      );
    }),
);

test('a byte order mark before COMPOSE_PROFILES does not hide its value', async () => {
  const tree = generatorTree();
  tree.write('.env', '\uFEFFCOMPOSE_PROFILES=database\n');

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(
    generatedFile(tree, '.env'),
    '\uFEFFCOMPOSE_PROFILES=database,backend,telemetry\nBACKEND_PORT=3000\nBACKEND_WATCH=true\nTELEMETRY_MCP_PORT=28766\n',
  );
});

test('an app with no --port gets the first port from 3000 that no app and no other service has', async () => {
  const tree = generatorTree();
  tree.write('.env', 'MAIL_PORT=3001\n');
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  await nodeAppGenerator(tree, { directory: 'apps/worker' });

  assert.match(generatedFile(tree, '.env.example'), /^BACKEND_PORT=3000$/m);
  for (const path of files)
    assert.match(generatedFile(tree, path), /^WORKER_PORT=3002$/m, path);
  assert.match(generatedFile(tree, 'apps/worker/.env.example'), /^PORT=3002$/m);
  assert.match(
    generatedFile(tree, 'compose.yml'),
    /- 127\.0\.0\.1:\$\{WORKER_PORT:-0\}:3002$/m,
  );
});

void test.each(
  [
    { asked: 3000, owner: 'apps/backend' },
    { asked: 5432, owner: 'DATABASE_PORT of .env.example' },
  ],
  ({ asked, owner }) =>
    test(`an app with --port ${asked} stops when ${owner} has it, and nothing is written`, async () => {
      const tree = generatorTree();
      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      tree.write(
        '.env.example',
        `${generatedFile(tree, '.env.example')}DATABASE_PORT=5432\n`,
      );
      // init writes a missing one again, so it also shows a stop after init.
      tree.delete('.editorconfig');
      const before = changes(tree);

      await assert.rejects(
        nodeAppGenerator(tree, { directory: 'apps/worker', port: asked }),
        {
          message: `${owner} has the port ${asked}, and two servers cannot listen on one port of this machine. Give apps/worker another --port, or leave it out to get a free one.`,
        },
      );

      assert.deepEqual(changes(tree), before);
    }),
);
