import assert from 'node:assert/strict';

import { type Tree, formatFiles, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import {
  type GeneratedManifest,
  readManifest,
} from '../../testing/generated-json.ts';
import {
  changes,
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { restoreComposeDev } from '../../testing/restore-compose-dev.ts';
import { restoreHostServe } from '../../testing/restore-host-serve.ts';
import moveLocalPostgresToCompose from './move-local-postgres-to-compose.ts';
import serveBackendsInCompose from './serve-backends-in-compose.ts';

const name = 'move-local-postgres-to-compose';
const backend = 'apps/backend';
const db = { root: 'packages/db', name: '@acme/db', database: 'acme' };
const evidence = {
  root: 'packages/evidence-db',
  name: '@acme/evidence-db',
  database: 'evidence',
};

async function today(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  await prismaGenerator(tree, { directory: db.root, backend });
  await prismaGenerator(tree, {
    directory: evidence.root,
    database: evidence.database,
  });
  return tree;
}

/** The workspace of `today` as 0.8.842 wrote it, after the other migration of this release. */
async function before(): Promise<Tree> {
  const tree = await today();
  restoreComposeDev(tree, db, evidence);
  restoreHostServe(tree);
  await formatFiles(tree);
  await serveBackendsInCompose(tree);
  return tree;
}

const stays = (why: string) => ({
  nextSteps: [
    `${name}: ${why}, so nothing changed. serve runs a backend in a container, which cannot reach a Postgres on 127.0.0.1. By hand: move the service database of compose.dev.yml to compose.yml, delete compose.dev.yml with the targets that name it, and run npx nx g @zukhruf/nx:prisma <db package> --backend <backend> for each pair: it writes the rest`,
  ],
});

test('a workspace with a backend and two db packages ends as a fresh one, and a second run writes nothing', async () => {
  const tree = await before();
  assert.ok(tree.exists('compose.dev.yml'));
  assert.doesNotMatch(generatedFile(tree, 'compose.yml'), /database/);

  const first = await moveLocalPostgresToCompose(tree);
  const migrated = fileContents(tree);
  const second = await moveLocalPostgresToCompose(tree);

  assert.deepEqual(migrated, fileContents(await today()));
  assert.deepEqual(first, { nextSteps: [] });
  assert.deepEqual(second, { nextSteps: [] });
  assert.deepEqual(fileContents(tree), migrated);
});

test('another port than 5432 goes to DATABASE_PORT', async () => {
  const tree = await before();
  tree.write(
    'compose.dev.yml',
    generatedFile(tree, 'compose.dev.yml').replace(':5432:', ':5435:'),
  );

  await moveLocalPostgresToCompose(tree);

  for (const path of ['.env.example', '.env'])
    assert.match(generatedFile(tree, path), /^DATABASE_PORT=5435$/m, path);
});

test('the other services of compose.dev.yml stay in it with their comments, and only the database leaves', async () => {
  const tree = await before();
  tree.write(
    'compose.dev.yml',
    generatedFile(tree, 'compose.dev.yml')
      .replace(
        '\nvolumes:\n',
        '\n  # Ours.\n  redis:\n    image: redis:8-alpine\n    volumes:\n      - redis:/data\n\nvolumes:\n',
      )
      .concat('  redis:\n'),
  );

  const { nextSteps } = await moveLocalPostgresToCompose(tree);

  assert.deepEqual(nextSteps, []);
  assert.equal(
    generatedFile(tree, 'compose.dev.yml'),
    `services:
  # Ours.
  redis:
    image: redis:8-alpine
    volumes:
      - redis:/data

volumes:
  redis:
`,
  );
  assert.match(generatedFile(tree, 'compose.yml'), /^ {2}database:$/m);
});

const notAsWritten =
  'compose.dev.yml is not as prisma wrote it, or another service of it needs the service database';

const inComposeDev =
  (from: string, to: string) =>
  (tree: Tree): void => {
    tree.write(
      'compose.dev.yml',
      generatedFile(tree, 'compose.dev.yml').replace(from, () => to),
    );
  };

void test.each(
  [
    {
      change: 'a key of a person in the service',
      make: inComposeDev('    restart:', '    shm_size: 1gb\n    restart:'),
      why: notAsWritten,
    },
    {
      change: 'a comment of a person in the service',
      make: inComposeDev('    restart:', '    # Ours.\n    restart:'),
      why: notAsWritten,
    },
    {
      change: 'another service that waits for the database',
      make: inComposeDev(
        '\nvolumes:\n',
        '\n  admin:\n    image: pgadmin\n    depends_on: [database]\n\nvolumes:\n',
      ),
      why: notAsWritten,
    },
    {
      change: 'no valid YAML in compose.dev.yml',
      make: inComposeDev('services:\n', 'services: [\n'),
      why: notAsWritten,
    },
    {
      change: 'a service database in compose.yml',
      make: (tree: Tree) => {
        tree.write(
          'compose.yml',
          `${generatedFile(tree, 'compose.yml')}  database:\n    image: x\n`,
        );
      },
      why: 'compose.yml already has a service database',
    },
    {
      change: 'a service migrate-build of a person in compose.yml',
      make: (tree: Tree) => {
        tree.write(
          'compose.yml',
          `${generatedFile(tree, 'compose.yml')}  migrate-build:\n    image: x\n`,
        );
      },
      why: 'compose.yml cannot get the service migrate, because it has a service migrate-build that prisma did not write. Add the service by hand',
    },
    {
      change: 'a target of a person that names compose.dev.yml',
      make: (tree: Tree) => {
        updateJson(
          tree,
          `${db.root}/package.json`,
          (manifest: GeneratedManifest) => {
            manifest.nx.targets['logs'] = {
              command: 'docker compose --file ../../compose.dev.yml logs',
            };
            return manifest;
          },
        );
      },
      why: 'packages/db/package.json names compose.dev.yml in a way that prisma did not write',
    },
  ],
  ({ change, make, why }) =>
    test(`a workspace with ${change} gets no edit, and one next step`, async () => {
      const tree = await before();
      make(tree);
      const files = changes(tree);

      const result = await moveLocalPostgresToCompose(tree);

      assert.deepEqual(result, stays(why));
      assert.deepEqual(changes(tree), files);
    }),
);

test('a backend whose service a person changed gets a next step with the keys, and the database moves', async () => {
  const tree = await before();
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replace(
      / {4}environment:\n {6}NODE_ENV: production\n.*\n.*\n/,
      '    environment:\n      - NODE_ENV=production\n',
    ),
  );

  const { nextSteps } = await moveLocalPostgresToCompose(tree);

  assert.match(generatedFile(tree, 'compose.yml'), /^ {2}database:$/m);
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    /^move-local-postgres-to-compose: compose\.yml has no service backend as node-app writes it .*"CONNECTION_STRING":"postgresql:\/\/postgres:postgres@database:5432\/acme"/,
  );
});

test('a file that still names compose.dev.yml after the move is in a next step', async () => {
  const tree = await before();
  tree.write(
    'tools/reset.sh',
    'docker compose --file compose.dev.yml down --volumes\n',
  );

  const { nextSteps } = await moveLocalPostgresToCompose(tree);

  assert.deepEqual(nextSteps, [
    `${name}: compose.dev.yml is gone, and tools/reset.sh still names it. The Postgres is the service database of compose.yml`,
  ]);
});

test('an up target that a person gave more keeps it, and names compose.yml', async () => {
  const tree = await before();
  const seed = 'node seed.ts';
  updateJson(
    tree,
    `${db.root}/package.json`,
    (manifest: {
      nx: { targets: { up: { options: { commands: string[] } } } };
    }) => {
      manifest.nx.targets.up.options.commands.push(seed);
      return manifest;
    },
  );

  await moveLocalPostgresToCompose(tree);

  const { up } = readManifest(tree, `${db.root}/package.json`).nx.targets;
  assert.partialDeepStrictEqual(up, {
    options: {
      commands: [
        'docker compose --file ../../compose.yml up --detach --wait database',
        'prisma migrate deploy',
        seed,
      ],
    },
  });
});

test('a compose.dev.yml of a repo with no db package stays', async () => {
  const tree = generatorTree();
  tree.write('compose.dev.yml', 'services:\n  database:\n    image: x\n');
  const files = changes(tree);

  const result = await moveLocalPostgresToCompose(tree);

  assert.deepEqual(result, { nextSteps: [] });
  assert.deepEqual(changes(tree), files);
});
