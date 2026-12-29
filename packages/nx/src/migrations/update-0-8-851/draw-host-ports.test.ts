import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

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
import { replaceIn } from '../../testing/replace-in.ts';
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

test('the files of the database that name two ports stay, with one next step, and the other addresses move', async () => {
  const variable = 'DATABASE_PORT';
  const edit = (tree: Tree) => {
    replaceIn(tree, '.env.example', [['@127.0.0.1:5432/', '@127.0.0.1:5435/']]);
  };
  const files =
    '.env.example (5432), packages/db/package.json (5432), packages/db/.env.example (5432), apps/backend/.env.example (5435), and in every clone, this one too, into the root .env (DATABASE_PORT), packages/db/.env (CONNECTION_STRING), apps/backend/.env (CONNECTION_STRING)';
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
});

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
