import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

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
TELEMETRY_MCP_PORT=<drawn>
TELEMETRY_UI_PORT=<drawn>
`;

/** A root env file, without the numbers that the generator drew for the telemetry. */
const readSwitches = (tree: Tree, path: string) =>
  generatedFile(tree, path).replace(
    /^(TELEMETRY_(?:MCP|UI)_PORT=)2\d{4}$/gm,
    '$1<drawn>',
  );

test('a workspace with no root .env gets the switches of an app of --bundler=esbuild in both files', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, {
    directory: 'apps/backend',
    port: 8080,
    bundler: 'esbuild',
  });

  for (const path of files)
    assert.equal(readSwitches(tree, path), common, path);
});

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
      readSwitches(tree, path),
      `${common.replace('=backend,telemetry\n', '=backend,telemetry,mail-worker\n')}MAIL_WORKER_PORT=4000
MAIL_WORKER_WATCH=true
`,
      path,
    );
});

void test.each(
  [
    [
      'COMPOSE_PROFILES="database, mail" # ours',
      'COMPOSE_PROFILES="database, mail,backend,telemetry" # ours',
    ],
    ['COMPOSE_PROFILES=*', 'COMPOSE_PROFILES=*'],
    [
      'COMPOSE_PROFILES=mail\nCOMPOSE_PROFILES=database',
      'COMPOSE_PROFILES=mail\nCOMPOSE_PROFILES=database,backend,telemetry',
    ],
  ] as const,
  ([own, expected]) =>
    test(`a root .env with ${own} gets what it lacks and keeps its values`, async () => {
      const tree = generatorTree();
      const mine = `BACKEND_PORT=9999\nBACKEND_WATCH=\n${own}\n`;
      tree.write('.env', mine);

      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      const first = readSwitches(tree, '.env');
      await nodeAppGenerator(tree, { directory: 'apps/backend' });

      assert.equal(
        first,
        `BACKEND_PORT=9999\nBACKEND_WATCH=\n${expected}\nTELEMETRY_MCP_PORT=<drawn>\nTELEMETRY_UI_PORT=<drawn>\n`,
      );
      assert.equal(readSwitches(tree, '.env'), first);
    }),
);

test('the values of a root .env with "export BACKEND_PORT=9999\\nexport BACKEND_WATCH=\\n" stay the ones that Compose reads', async () => {
  const own = 'export BACKEND_PORT=9999\nexport BACKEND_WATCH=\n';
  const tree = generatorTree();
  tree.write('.env', own);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(
    readSwitches(tree, '.env'),
    `${own}COMPOSE_PROFILES=backend,telemetry\nTELEMETRY_MCP_PORT=<drawn>\nTELEMETRY_UI_PORT=<drawn>\n`,
  );
});

test('an app with --port 4100 stops when BACKEND_PORT of .env has it, and nothing is written', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', port: 4100 });
  tree.write(
    '.env.example',
    `${generatedFile(tree, '.env.example')}DATABASE_PORT=5432\n`,
  );
  // init writes a missing one again, so it also shows a stop after init.
  tree.delete('.editorconfig');
  const before = changes(tree);

  await assert.rejects(
    nodeAppGenerator(tree, { directory: 'apps/worker', port: 4100 }),
    {
      message:
        'BACKEND_PORT of .env has the port 4100, and two servers cannot listen on one port of this machine. Give apps/worker another --port, or leave it out to get a free one.',
    },
  );

  assert.deepEqual(changes(tree), before);
});
