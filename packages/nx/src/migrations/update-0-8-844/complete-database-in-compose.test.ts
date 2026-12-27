import assert from 'node:assert/strict';

import { type Tree, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { restoreDefaultPorts } from '../../testing/restore-default-ports.ts';
import completeDatabaseInCompose from './complete-database-in-compose.ts';

const name = 'complete-database-in-compose';
const backend = 'apps/backend';
const db = 'packages/db';
const url = 'postgresql://postgres:postgres@database:5432/acme';

async function today(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  await prismaGenerator(tree, { directory: db, backend, port: 5435 });
  restoreDefaultPorts(tree);
  return tree;
}

/** The workspace of `today` with the database as prisma 0.8.843 wrote it. */
async function before(): Promise<Tree> {
  const tree = await today();
  updateJson(
    tree,
    `${db}/package.json`,
    (manifest: {
      nx: { targets: { up: { options: { env: Record<string, string> } } } };
    }) => {
      delete manifest.nx.targets.up.options.env['DATABASE_PORT'];
      return manifest;
    },
  );
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml')
      .replace(`\${BACKEND_CONNECTION_STRING:-${url}}`, url)
      .replace('${MIGRATE_REQUIRED:-false}', 'false'),
  );
  return tree;
}

test('a workspace of prisma 0.8.843 ends as a fresh one, and a second run writes nothing', async () => {
  const tree = await before();
  const fresh = fileContents(await today());
  assert.notDeepEqual(fileContents(tree), fresh);

  const first = await completeDatabaseInCompose(tree);
  const migrated = fileContents(tree);
  const second = await completeDatabaseInCompose(tree);

  assert.deepEqual(migrated, fresh);
  assert.deepEqual(first, { nextSteps: [] });
  assert.deepEqual(second, { nextSteps: [] });
  assert.deepEqual(fileContents(tree), migrated);
});

test('a URL, a port and a dependency that a person set stay', async () => {
  const tree = await before();
  const compose = generatedFile(tree, 'compose.yml')
    .replace(url, `${url}?schema=ours`)
    .replace(/(migrate:\n.*\n {8}required: )false/, '$1true');
  tree.write('compose.yml', compose);
  updateJson(
    tree,
    `${db}/package.json`,
    (manifest: {
      nx: { targets: { up: { options: { env: Record<string, string> } } } };
    }) => {
      manifest.nx.targets.up.options.env['DATABASE_PORT'] = '6000';
      return manifest;
    },
  );
  const written = fileContents(tree);

  const { nextSteps } = await completeDatabaseInCompose(tree);

  assert.deepEqual(nextSteps, []);
  assert.deepEqual(fileContents(tree), written);
});

/** A workspace whose team runs Postgres on the machine: no compose file has the database. */
async function ownPostgres(): Promise<Tree> {
  const tree = await today();
  const alone = generatorTree();
  await nodeAppGenerator(alone, { directory: backend });
  tree.write('compose.yml', generatedFile(alone, 'compose.yml'));
  return tree;
}

test('a backend in a container whose Postgres runs on the machine gets a next step, and following it connects the two', async () => {
  const tree = await ownPostgres();

  const { nextSteps } = await completeDatabaseInCompose(tree);

  assert.deepEqual(nextSteps, [
    `${name}: serve runs ${backend} in a container, and its CONNECTION_STRING names this machine, which is the container there. compose.yml has no service database. By hand: (1) run npx nx g @zukhruf/nx:prisma ${db} --backend ${backend}, which adds the service and connects the backend. (2) In each target that names compose.dev.yml, name compose.yml, end the command of down with "down database", and give the env of up DATABASE_PORT with the port of its CONNECTION_STRING. To keep a Postgres that you run yourself, name host.docker.internal in the CONNECTION_STRING of the .env of each backend, which Docker Desktop resolves`,
  ]);
  await prismaGenerator(tree, { directory: db, backend });
  assert.equal(
    generatedFile(tree, 'compose.yml'),
    generatedFile(await today(), 'compose.yml'),
  );
});

function replaceText(
  tree: Tree,
  path: string,
  from: string | RegExp,
  to: string,
): void {
  const before = generatedFile(tree, path);
  const after = before.replace(from, () => to);
  assert.notEqual(after, before, path);
  tree.write(path, after);
}

const onDocker =
  'postgresql://postgres:postgres@host.docker.internal:5435/acme';

void test.each(
  [
    {
      place: 'its .env',
      make: (tree: Tree) => {
        replaceText(
          tree,
          `${backend}/.env`,
          '127.0.0.1:5435',
          'host.docker.internal:5435',
        );
      },
    },
    {
      place: 'its .env.example, with no .env',
      make: (tree: Tree) => {
        replaceText(
          tree,
          `${backend}/.env.example`,
          '127.0.0.1:5435',
          'host.docker.internal:5435',
        );
        tree.delete(`${backend}/.env`);
      },
    },
    {
      place: 'the environment of its service',
      make: (tree: Tree) => {
        replaceText(
          tree,
          'compose.yml',
          'HOST: 0.0.0.0',
          `HOST: 0.0.0.0\n      CONNECTION_STRING: ${onDocker}`,
        );
      },
    },
    {
      place: 'the environment of its service, by a variable of the root .env',
      make: (tree: Tree) => {
        tree.write('.env', `${generatedFile(tree, '.env')}OURS=${onDocker}\n`);
        replaceText(
          tree,
          'compose.yml',
          /environment:\n {6}HOST: 0\.0\.0\.0\n {6}PORT: 3000/,
          'environment:\n      - HOST=0.0.0.0\n      - PORT=3000\n      - CONNECTION_STRING=${OURS:-postgresql://127.0.0.1/acme}',
        );
      },
    },
  ],
  ({ place, make }) =>
    test(`a backend that gets a Postgres of the machine from ${place} gets no next step`, async () => {
      const tree = await ownPostgres();
      make(tree);

      const { nextSteps } = await completeDatabaseInCompose(tree);

      assert.deepEqual(nextSteps, []);
    }),
);

test('a service whose environment names this machine gets the next step, whatever its .env has', async () => {
  const tree = await ownPostgres();
  replaceText(
    tree,
    `${backend}/.env`,
    '127.0.0.1:5435',
    'host.docker.internal:5435',
  );
  replaceText(
    tree,
    'compose.yml',
    'HOST: 0.0.0.0',
    'HOST: 0.0.0.0\n      CONNECTION_STRING: postgresql://localhost/acme',
  );

  const { nextSteps } = await completeDatabaseInCompose(tree);

  assert.equal(nextSteps.length, 1);
});

test('a root .env with another port than the URL of up gets a next step, until the two are one', async () => {
  const tree = await today();
  const env = generatedFile(tree, '.env');
  tree.write('.env', env.replace('DATABASE_PORT=5435', 'DATABASE_PORT=5999'));

  const { nextSteps } = await completeDatabaseInCompose(tree);

  assert.deepEqual(nextSteps, [
    `${name}: DATABASE_PORT is 5999 in the root .env, and the CONNECTION_STRING of ${db} names port 5435, so up and serve publish the database on two ports, and each starts it again. By hand: set DATABASE_PORT=5435 in the root .env. To keep 5999, name it in the root .env.example, in the env of the up target of each db package, and in the CONNECTION_STRING of the .env.example and .env of each db package and backend`,
  ]);
  tree.write('.env', env);
  assert.deepEqual(await completeDatabaseInCompose(tree), { nextSteps: [] });
});

test('a backend whose serve runs on the host reaches a Postgres of the machine, so it gets no next step', async () => {
  const tree = await ownPostgres();
  tree.write(
    `${backend}/package.json`,
    generatedFile(tree, `${backend}/package.json`).replace(
      'docker compose up --build --watch backend',
      'node src/server.ts',
    ),
  );

  const { nextSteps } = await completeDatabaseInCompose(tree);

  assert.deepEqual(nextSteps, []);
});
