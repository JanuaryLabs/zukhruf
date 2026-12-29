import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import authGenerator from '../../generators/auth/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import pairGenerator from '../../generators/pair/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { replaceIn, replaceText } from '../../testing/replace-in.ts';
import { restoreDefaultPorts } from '../../testing/restore-default-ports.ts';
import { restorePortlessByScope } from '../../testing/restore-portless-by-scope.ts';
import drawHostPorts from './draw-host-ports.ts';

const name = 'draw-host-ports';
const backend = 'apps/backend';
const db = 'packages/db';

/** The port that 0.8.850 gave the MCP server of each workspace of the root package `@workspace/source`. */
const hashed = '29139';

/** A workspace of the root package `@workspace/source` with the ports that 0.8.850 gave each. */
async function before(): Promise<Tree> {
  const tree = generatorTree('@workspace/source');
  await nodeAppGenerator(tree, { directory: backend });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: backend, web: 'apps/web' });
  await prismaGenerator(tree, { directory: db, backend });
  await authGenerator(tree, { backend, db });
  restoreDefaultPorts(tree);
  restorePortlessByScope(tree, {
    root: backend,
    scope: 'workspace',
    port: 3000,
  });
  // 0.8.850 wrote no viewer.
  for (const path of ['.env.example', '.env'])
    tree.write(
      path,
      generatedFile(tree, path).replace(/^TELEMETRY_UI_PORT=.*\n/m, ''),
    );
  return tree;
}

const drawn = (tree: Tree, variable: string) =>
  new RegExp(`^${variable}=(2\\d{4})$`, 'm').exec(
    generatedFile(tree, '.env.example'),
  )?.[1] ?? assert.fail(`${variable} has no drawn port`);

/** The files that a generator wrote, with each old port of this machine replaced as a person would do it by hand. */
function withPorts(
  files: Map<string, string | undefined>,
  { app, database, mcp }: { app: string; database: string; mcp: string },
): Map<string, string | undefined> {
  return new Map(
    [...files].map(([path, content]) => [
      path,
      content
        ?.replaceAll(
          /(^BACKEND_PORT=|--app-port |\/\/localhost:|\/\/127\.0\.0\.1:)3000\b/gm,
          `$1${app}`,
        )
        .replaceAll(
          /(^DATABASE_PORT=|"DATABASE_PORT": ?"|@127\.0\.0\.1:)5432\b/gm,
          `$1${database}`,
        )
        .replaceAll(hashed, mcp),
    ]),
  );
}

const changed = (moves: string) =>
  `${name}: The stack has new ports on this machine (${moves}), and Git does not carry a .env, so in every clone, this one too, copy the new numbers from each .env.example into the .env beside it: the root .env (BACKEND_PORT, DATABASE_PORT, TELEMETRY_MCP_PORT), apps/backend/.env (BETTER_AUTH_URL, CONNECTION_STRING), packages/db/.env (CONNECTION_STRING); then start a running stack again, and change the old numbers in a saved connection of a database client and in a callback URL with localhost at a sign-in provider.`;

const stillOld = (files: string) =>
  `${name}: These files still name localhost with an old port, so write the new number where it means the stack: ${files}.`;

test('a workspace with the ports of 0.8.850 gets drawn ones in each file that names them and in no other, and a second run changes nothing', async () => {
  const tree = await before();
  const written = fileContents(tree);
  assert.match(
    generatedFile(tree, '.env.example'),
    /^BACKEND_PORT=3000\n(?:.*\n)+TELEMETRY_MCP_PORT=29139\nDATABASE_PORT=5432$/m,
  );

  const first = await drawHostPorts(tree);
  const migrated = fileContents(tree);
  const second = await drawHostPorts(tree);

  const app = drawn(tree, 'BACKEND_PORT');
  const database = drawn(tree, 'DATABASE_PORT');
  const mcp = drawn(tree, 'TELEMETRY_MCP_PORT');
  assert.equal(new Set([app, database, mcp]).size, 3);
  assert.deepEqual(migrated, withPorts(written, { app, database, mcp }));
  assert.deepEqual(first, {
    nextSteps: [
      changed(
        `BACKEND_PORT from 3000 to ${app}, DATABASE_PORT from 5432 to ${database}, TELEMETRY_MCP_PORT from ${hashed} to ${mcp}`,
      ),
    ],
  });
  assert.deepEqual(second, { nextSteps: [] });
  assert.deepEqual(fileContents(tree), migrated);
});

test('two workspaces of one root name no longer get the same ports', async () => {
  const trees = [await before(), await before()];

  for (const tree of trees) await drawHostPorts(tree);

  // One port of the two can be equal by chance, about once in 1,000 runs.
  const [first, second] = trees.map((tree) =>
    ['BACKEND_PORT', 'DATABASE_PORT', 'TELEMETRY_MCP_PORT'].map((variable) =>
      drawn(tree, variable),
    ),
  );
  assert.notDeepEqual(first, second);
});

test('a second app gets a port of its own in place of the next one after 3000', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend, port: 3000 });
  await nodeAppGenerator(tree, { directory: 'apps/worker', port: 3001 });
  restorePortlessByScope(tree, { root: backend, port: 3000 });
  restorePortlessByScope(tree, { root: 'apps/worker', port: 3001 });

  await drawHostPorts(tree);

  assert.match(
    generatedFile(tree, 'apps/worker/package.json'),
    new RegExp(` --app-port ${drawn(tree, 'WORKER_PORT')} `),
  );
  assert.notEqual(drawn(tree, 'WORKER_PORT'), drawn(tree, 'BACKEND_PORT'));
});

test('ports that a person chose stay', async () => {
  const tree = await before();
  for (const [path, content = ''] of fileContents(tree))
    tree.write(
      path,
      content
        .replaceAll(
          /(^BACKEND_PORT=|--app-port |\/\/localhost:|\/\/127\.0\.0\.1:)3000\b/gm,
          '$14100',
        )
        .replaceAll(
          /(^DATABASE_PORT=|"DATABASE_PORT": ?"|@127\.0\.0\.1:)5432\b/gm,
          '$15435',
        )
        .replaceAll(hashed, '28540'),
    );
  const own = fileContents(tree);

  const result = await drawHostPorts(tree);

  assert.deepEqual(result, { nextSteps: [] });
  assert.deepEqual(fileContents(tree), own);
});

test('a port with no number in the root .env.example is named beside the files that have one', async () => {
  const tree = await before();
  tree.write(
    '.env.example',
    generatedFile(tree, '.env.example').replace(
      'BACKEND_PORT=3000',
      'BACKEND_PORT=',
    ),
  );

  const { nextSteps } = await drawHostPorts(tree);

  assert.match(
    nextSteps[0] ?? '',
    /write one number into \.env\.example \(none\), apps\/backend\/package\.json \(3000\), apps\/web\/vite\.config\.ts \(3000\), apps\/backend\/\.env\.example \(3000\), and in every clone, this one too, into the root \.env \(BACKEND_PORT\), apps\/backend\/\.env \(BETTER_AUTH_URL\)\.$/,
  );
});

void test.each(
  [
    {
      address: 'the app',
      variable: 'BACKEND_PORT',
      edit: (tree: Tree) => {
        replaceIn(tree, 'package.json', [
          ['--app-port 3000', '--app-port 4100'],
        ]);
      },
      files:
        '.env.example (3000), apps/backend/package.json (4100), apps/web/vite.config.ts (3000), apps/backend/.env.example (3000), and in every clone, this one too, into the root .env (BACKEND_PORT), apps/backend/.env (BETTER_AUTH_URL)',
    },
    {
      address: 'the database',
      variable: 'DATABASE_PORT',
      edit: (tree: Tree) => {
        replaceIn(tree, '.env.example', [
          ['@127.0.0.1:5432/', '@127.0.0.1:5435/'],
        ]);
      },
      files:
        '.env.example (5432), packages/db/package.json (5432), packages/db/.env.example (5432), apps/backend/.env.example (5435), and in every clone, this one too, into the root .env (DATABASE_PORT), packages/db/.env (CONNECTION_STRING), apps/backend/.env (CONNECTION_STRING)',
    },
    {
      address: 'the MCP server',
      variable: 'TELEMETRY_MCP_PORT',
      edit: (tree: Tree) => {
        tree.write(
          '.mcp.json',
          generatedFile(tree, '.mcp.json').replace(hashed, '28540'),
        );
      },
      files: `.env.example (${hashed}), .mcp.json (28540), and in every clone, this one too, into the root .env (TELEMETRY_MCP_PORT)`,
    },
  ],
  ({ address, variable, edit, files }) =>
    test(`the files of ${address} that name two ports stay, with one next step, and the other addresses move`, async () => {
      const tree = await before();
      edit(tree);
      const written = fileContents(tree);

      const { nextSteps } = await drawHostPorts(tree);

      const port = (name: string, old: string) =>
        name === variable ? old : drawn(tree, name);
      assert.deepEqual(
        fileContents(tree),
        withPorts(written, {
          app: port('BACKEND_PORT', '3000'),
          database: port('DATABASE_PORT', '5432'),
          mcp: port('TELEMETRY_MCP_PORT', hashed),
        }),
      );
      assert.equal(nextSteps.length, 2);
      assert.equal(
        nextSteps[0],
        `${name}: ${variable} is one port of this machine, and its files name different ones, so nothing of it changed: write one number into ${files}.`,
      );
    }),
);

test('a person who writes one number into each place that the step names has one address', async () => {
  const tree = await before();
  replaceText(
    tree,
    `${backend}/package.json`,
    '--app-port 3000',
    '--app-port 4100',
  );
  const { nextSteps } = await drawHostPorts(tree);

  const named = [
    ...(nextSteps[0] ?? '').matchAll(/([\w./-]+) \((?:\d+|[A-Z_, ]+)\)/g),
  ].map(([, path = '']) => path);
  for (const path of named)
    tree.write(
      path,
      generatedFile(tree, path).replaceAll(
        /(^BACKEND_PORT=|--app-port |\/\/localhost:|\/\/127\.0\.0\.1:)(?:3000|4100)\b/gm,
        '$125123',
      ),
    );

  const old = [...fileContents(tree)].filter(
    ([path, content = '']) =>
      path !== 'compose.yml' &&
      /BACKEND_PORT=[34]|--app-port [34]|(?:localhost|127\.0\.0\.1):(?:3000|4100)/.test(
        content,
      ),
  );
  assert.deepEqual(old, []);
  assert.deepEqual(await drawHostPorts(tree), { nextSteps: [] });
});

test('a snapshot with the files of Git only names each .env that a clone has', async () => {
  const tree = await before();
  for (const path of ['.env', `${backend}/.env`, `${db}/.env`])
    tree.delete(path);

  const { nextSteps } = await drawHostPorts(tree);

  const app = drawn(tree, 'BACKEND_PORT');
  const database = drawn(tree, 'DATABASE_PORT');
  const mcp = drawn(tree, 'TELEMETRY_MCP_PORT');
  assert.deepEqual(nextSteps, [
    changed(
      `BACKEND_PORT from 3000 to ${app}, DATABASE_PORT from 5432 to ${database}, TELEMETRY_MCP_PORT from ${hashed} to ${mcp}`,
    ),
  ]);
});

void test.each([backend, 'apps/worker'], (proxied) =>
  test(`a web app that is paired with two backends and calls ${proxied} moves with that one, and the other moves too`, async () => {
    const tree = await before();
    await nodeAppGenerator(tree, { directory: 'apps/worker', port: 3001 });
    await pairGenerator(tree, { api: 'apps/worker', web: 'apps/web' });
    // The second pair takes 3000 for the port of a web app alone.
    if (proxied === backend)
      replaceText(
        tree,
        'apps/web/vite.config.ts',
        "'http://127.0.0.1:3001'",
        "'http://127.0.0.1:3000'",
      );

    const { nextSteps } = await drawHostPorts(tree);

    const port = drawn(
      tree,
      proxied === backend ? 'BACKEND_PORT' : 'WORKER_PORT',
    );
    assert.match(
      generatedFile(tree, 'apps/web/vite.config.ts'),
      new RegExp(`\\?\\? 'http://127\\.0\\.0\\.1:${port}'`),
    );
    assert.notEqual(drawn(tree, 'WORKER_PORT'), drawn(tree, 'BACKEND_PORT'));
    assert.equal(nextSteps.length, 1, nextSteps.join('\n'));
  }),
);

test('a .env of a developer changes only where it has the old port', async () => {
  const tree = await before();
  tree.write('.env', 'BACKEND_PORT=3000 # mine\nDATABASE_PORT=5999\n');
  tree.write(
    `${db}/.env`,
    'CONNECTION_STRING=postgresql://me:pw@127.0.0.1:5999/acme\nSHADOW_CONNECTION_STRING="postgres://me@localhost/shadow"\n',
  );

  await drawHostPorts(tree);

  const app = drawn(tree, 'BACKEND_PORT');
  assert.equal(
    generatedFile(tree, '.env'),
    `BACKEND_PORT=${app} # mine\nDATABASE_PORT=5999\n`,
  );
  assert.equal(
    generatedFile(tree, `${db}/.env`),
    `CONNECTION_STRING=postgresql://me:pw@127.0.0.1:5999/acme\nSHADOW_CONNECTION_STRING="postgres://me@localhost/shadow"\n`,
  );
});

test('a .env whose stack is on another port keeps the URL of a database on 5432, also with the name of the stack', async () => {
  const tree = await before();
  tree.write('.env', 'DATABASE_PORT=5999\n');
  const own = 'CONNECTION_STRING=postgresql://me@localhost:5432/acme\n';
  tree.write(`${db}/.env`, own);
  const path = `${backend}/.env`;
  const legacy = 'LEGACY_DB=postgres://me@localhost:5432/legacy\n';
  tree.write(path, `${generatedFile(tree, path)}${legacy}`);

  const { nextSteps } = await drawHostPorts(tree);

  assert.equal(generatedFile(tree, `${db}/.env`), own);
  assert.ok(generatedFile(tree, path).endsWith(legacy));
  assert.equal(nextSteps.length, 1, nextSteps.join('\n'));
});

test('another database on the old port stays, and the next step names its file', async () => {
  const tree = await before();
  const path = `${backend}/.env`;
  const legacy = 'LEGACY_DB=postgres://me@localhost:5432/legacy\n';
  tree.write(path, `${generatedFile(tree, path)}${legacy}`);

  const { nextSteps } = await drawHostPorts(tree);

  const env = generatedFile(tree, path);
  assert.ok(env.endsWith(legacy));
  assert.match(
    env,
    new RegExp(
      `^CONNECTION_STRING=.*@127\\.0\\.0\\.1:${drawn(tree, 'DATABASE_PORT')}/`,
      'm',
    ),
  );
  assert.equal(nextSteps[1], stillOld(`${path} (5432)`));
});

void test.each(
  [
    {
      form: 'localhost',
      edit: (tree: Tree) => {
        replaceText(tree, '.mcp.json', '127.0.0.1', 'localhost');
      },
    },
    {
      form: 'headers before the URL',
      edit: (tree: Tree) => {
        tree.write(
          '.mcp.json',
          `{"mcpServers":{"telemetry":{"headers":{"X-A":"b"},"url":"http://127.0.0.1:${hashed}/mcp"}}}`,
        );
      },
    },
    {
      form: 'comments and a trailing comma',
      edit: (tree: Tree) => {
        tree.write(
          '.mcp.json',
          `{\n  "mcpServers": {\n    // "telemetry": { "url": "none" }\n    "telemetry": { /* } */ "url": "http://127.0.0.1:${hashed}/mcp", },\n  },\n}\n`,
        );
      },
    },
  ],
  ({ form, edit }) =>
    test(`the URL of .mcp.json with ${form} moves with its variable`, async () => {
      const tree = await before();
      edit(tree);

      const { nextSteps } = await drawHostPorts(tree);

      const mcp = generatedFile(tree, '.mcp.json');
      assert.match(
        mcp,
        new RegExp(`:${drawn(tree, 'TELEMETRY_MCP_PORT')}/mcp"`),
      );
      assert.doesNotMatch(mcp, new RegExp(hashed));
      assert.equal(nextSteps.length, 1);
    }),
);

test('--app-port with an equals sign moves with its variable', async () => {
  const tree = await before();
  const path = `${backend}/package.json`;
  replaceText(tree, path, '--app-port 3000', '--app-port=3000');

  await drawHostPorts(tree);

  assert.ok(
    generatedFile(tree, path).includes(
      ` --app-port=${drawn(tree, 'BACKEND_PORT')} `,
    ),
  );
});

test('each file of Git that still has an old port after the move is in a next step', async () => {
  const tree = await before();
  replaceText(
    tree,
    'apps/web/vite.config.ts',
    "?? 'http://127.0.0.1:3000'",
    '|| "http://127.0.0.1:3000"',
  );
  tree.write('docs/run.md', 'Open http://localhost:3000 and localhost:30001.');
  tree.write('.gitignore', `${generatedFile(tree, '.gitignore')}/notes\n`);
  tree.write('notes/mine.md', 'http://localhost:3000');

  const { nextSteps } = await drawHostPorts(tree);

  assert.equal(
    nextSteps[1],
    stillOld('apps/web/vite.config.ts (3000), docs/run.md (3000)'),
  );
});

test('an address that compose.yml publishes on a port of a person stays', async () => {
  const tree = await before();
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replace(
      '${DATABASE_PORT:-0}:5432',
      '5432:5432',
    ),
  );

  await drawHostPorts(tree);

  assert.match(generatedFile(tree, '.env.example'), /^DATABASE_PORT=5432$/m);
  assert.match(
    generatedFile(tree, `${db}/.env.example`),
    /@127\.0\.0\.1:5432\//,
  );
});

test('a telemetry MCP server with no port, as add-local-telemetry writes it, gets one that .mcp.json names', async () => {
  const tree = await before();
  tree.delete('.mcp.json');
  for (const path of ['.env.example', '.env'])
    tree.write(
      path,
      generatedFile(tree, path).replace(/^TELEMETRY_MCP_PORT=.*\n/m, ''),
    );

  const { nextSteps } = await drawHostPorts(tree);

  const port = drawn(tree, 'TELEMETRY_MCP_PORT');
  assert.notEqual(drawn(tree, 'TELEMETRY_UI_PORT'), port);
  assert.match(
    generatedFile(tree, '.mcp.json'),
    new RegExp(`"url": "http://127\\.0\\.0\\.1:${port}/mcp"`),
  );
  assert.match(
    nextSteps[0] ?? '',
    /, TELEMETRY_MCP_PORT is new, TELEMETRY_UI_PORT is new\), .* the root \.env \(BACKEND_PORT, DATABASE_PORT, TELEMETRY_MCP_PORT, TELEMETRY_UI_PORT\)/,
  );
});

test('a compose.yml that is no YAML keeps every port, with one next step', async () => {
  const tree = await before();
  tree.write('compose.yml', 'services: [\n');
  const written = fileContents(tree);

  const { nextSteps } = await drawHostPorts(tree);

  assert.deepEqual(fileContents(tree), written);
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    /^draw-host-ports: compose\.yml is not valid YAML: /,
  );
});

test('a workspace with no stack stays as it is', async () => {
  const tree = generatorTree();
  const written = fileContents(tree);

  const result = await drawHostPorts(tree);

  assert.deepEqual(result, { nextSteps: [] });
  assert.deepEqual(fileContents(tree), written);
});
