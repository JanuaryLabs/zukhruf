import assert from 'node:assert/strict';

import { type Tree, formatFiles, parseJson, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readComposeServices } from '../../generators/compose.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import { readComposeConfig } from '../../testing/compose-config.ts';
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
import { removeTelemetry } from '../../testing/remove-telemetry.ts';
import { restoreComposeDev } from '../../testing/restore-compose-dev.ts';
import { restoreDefaultPorts } from '../../testing/restore-default-ports.ts';
import { restoreHostServe } from '../../testing/restore-host-serve.ts';
import { restoreServeWithoutPull } from '../../testing/restore-serve-without-pull.ts';
import { restoreWatchWithoutCompileCache } from '../../testing/restore-watch-without-compile-cache.ts';
import completeDatabaseInCompose from '../update-0-8-844/complete-database-in-compose.ts';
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
  restoreDefaultPorts(tree);
  restoreServeWithoutPull(tree);
  return tree;
}

/** The workspace of `today` as 0.8.843 wrote it. */
async function release(): Promise<Tree> {
  const tree = await today();
  removeTelemetry(tree);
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

const stepsByHand =
  'serve runs a backend in a container, which cannot reach a Postgres on 127.0.0.1. By hand: (1) move the service database and its volume from compose.dev.yml into compose.yml, and give the service profiles: [database]. When compose.yml already has a volume database, give the moved one another key. When one of the two files has a name, the volume has one, or its key is another one now, give the volume in compose.yml the name that docker volume ls prints, so the data stays. (2) In each target that names compose.dev.yml, name compose.yml, end the command of down with "down database", and give the env of up DATABASE_PORT with the port of its CONNECTION_STRING. (3) Delete compose.dev.yml when nothing else is in it. (4) Run npx nx g @zukhruf/nx:prisma <db package> --backend <backend> for each pair: it writes the rest';

const stays = (why: string) => ({
  nextSteps: [`${name}: ${why}, so nothing changed. ${stepsByHand}`],
});

test('a workspace with a backend and two db packages ends as a fresh one, and a second run writes nothing', async () => {
  const tree = await before();
  assert.ok(tree.exists('compose.dev.yml'));
  assert.doesNotMatch(generatedFile(tree, 'compose.yml'), /database/);

  const first = await moveLocalPostgresToCompose(tree);
  await completeDatabaseInCompose(tree);
  const migrated = fileContents(tree);
  const second = await moveLocalPostgresToCompose(tree);

  assert.deepEqual(migrated, fileContents(await release()));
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

const hasName =
  'compose.yml has a name of its own, so its volume would be a new and empty one';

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
      change: 'a project name in compose.dev.yml',
      make: inComposeDev('services:\n', 'name: acme-dev\nservices:\n'),
      why: notAsWritten,
    },
    {
      change: 'a volume name in compose.dev.yml',
      make: inComposeDev(
        'volumes:\n  database:\n',
        'volumes:\n  database:\n    name: acme-pgdata\n    external: true\n',
      ),
      why: notAsWritten,
    },
    {
      change: 'another volume and no other service in compose.dev.yml',
      make: inComposeDev(
        'volumes:\n  database:\n',
        'volumes:\n  database:\n  dumps:\n',
      ),
      why: notAsWritten,
    },
    {
      change: 'a project name in compose.yml',
      make: (tree: Tree) => {
        tree.write(
          'compose.yml',
          `name: acme-stack\n${generatedFile(tree, 'compose.yml')}`,
        );
      },
      why: hasName,
    },
    {
      change: 'a project name in quotes in compose.yml',
      make: (tree: Tree) => {
        tree.write(
          'compose.yml',
          `"name": acme-stack\n${generatedFile(tree, 'compose.yml')}`,
        );
      },
      why: hasName,
    },
    {
      change: 'a volume database with a name in compose.yml',
      make: (tree: Tree) => {
        tree.write(
          'compose.yml',
          `${generatedFile(tree, 'compose.yml')}\nvolumes: { database: { name: other-data } }\n`,
        );
      },
      why: 'compose.yml has a volume database with keys of its own, so the Postgres would start on that one',
    },
    {
      change: 'another service on a volume database in compose.yml',
      make: (tree: Tree) => {
        tree.write(
          'compose.yml',
          `${generatedFile(tree, 'compose.yml')}  mysql:\n    image: mysql\n    volumes: ['database:/var/lib/mysql']\n\nvolumes:\n  database:\n`,
        );
      },
      why: 'compose.yml cannot get the service database, because it has a volume database that prisma did not write. Add the service by hand, with a volume of another name',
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

/** The volume that the service database of the file mounts in Docker. */
async function mountedVolume(
  files: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  const { json } = await readComposeConfig(files, signal, {
    COMPOSE_PROFILES: 'database',
  });
  const { services, volumes } = parseJson<{
    services: Record<string, { volumes: { source: string }[] }>;
    volumes: Record<string, { name: string }>;
  }>(json);
  const key = services['database']?.volumes[0]?.source ?? '';
  const { name: volume = '' } = volumes[key] ?? {};
  assert.notEqual(volume, '');
  return volume;
}

void test.each(
  [
    { compose: 'no volume', key: 'database', own: '' },
    {
      compose: 'a volume database of a person',
      key: 'postgres',
      own: '  database:\n    name: other-data\n',
    },
  ],
  ({ compose: has, key, own }) =>
    test(`a workspace with ${has} in compose.yml that follows the next step of both migrations by hand serves the backend with its database and its data`, async (t) => {
      const tree = await before();
      tree.write(
        'compose.dev.yml',
        generatedFile(tree, 'compose.dev.yml')
          .replace('services:\n', 'name: acme-dev\nservices:\n')
          .replace('18-alpine', '17-alpine'),
      );
      const dev = generatedFile(tree, 'compose.dev.yml');
      const compose = generatedFile(tree, 'compose.yml');
      if (own !== '') tree.write('compose.yml', `${compose}\nvolumes:\n${own}`);

      const moved = await moveLocalPostgresToCompose(tree);
      const completed = await completeDatabaseInCompose(tree);

      assert.deepEqual(moved, stays(notAsWritten));
      assert.deepEqual(completed.nextSteps, [
        `complete-database-in-compose: compose.dev.yml is still there, and compose.yml has no service database. ${stepsByHand}. To keep a Postgres that you run yourself, name host.docker.internal in the CONNECTION_STRING of the .env of each backend, which Docker Desktop resolves`,
      ]);

      // (1)
      const volume = await mountedVolume({ 'compose.yml': dev }, t.signal);
      const service = dev
        .slice(dev.indexOf('  database:\n'), dev.indexOf('\nvolumes:\n'))
        .replace('  database:\n', '  database:\n    profiles: [database]\n')
        .replace('- database:/', `- ${key}:/`);
      tree.write(
        'compose.yml',
        `${compose}\n${service}\nvolumes:\n${own}  ${key}:\n    name: ${volume}\n`,
      );
      // (2)
      for (const { root } of [db, evidence])
        tree.write(
          `${root}/package.json`,
          generatedFile(tree, `${root}/package.json`)
            .replaceAll('compose.dev.yml', 'compose.yml')
            .replace('compose.yml down"', 'compose.yml down database"')
            .replace('"env": {', '"env": { "DATABASE_PORT": "5432",'),
        );
      // (3)
      tree.delete('compose.dev.yml');
      // (4)
      await prismaGenerator(tree, { directory: db.root, backend });
      await prismaGenerator(tree, { directory: evidence.root });

      assert.equal(
        await mountedVolume(
          {
            'compose.yml': generatedFile(tree, 'compose.yml'),
            '.env': generatedFile(tree, '.env'),
          },
          t.signal,
        ),
        volume,
      );
      const fresh = await today();
      const targets = (tree: Tree) =>
        [db, evidence].map(
          ({ root }) => readManifest(tree, `${root}/package.json`).nx.targets,
        );
      assert.deepEqual(targets(tree), targets(fresh));
      assert.match(
        generatedFile(tree, 'compose.yml'),
        /image: postgres:17-alpine/,
      );
      const services = readComposeServices(tree);
      const wanted = readComposeServices(fresh);
      assert.deepEqual(services['migrate'], wanted['migrate']);
      assert.deepEqual(services['backend-build'], wanted['backend-build']);
      assert.match(
        generatedFile(tree, '.env'),
        /^COMPOSE_PROFILES=backend,database$/m,
      );
      assert.match(generatedFile(tree, '.env'), /^DATABASE_PORT=5432$/m);
      assert.deepEqual(await completeDatabaseInCompose(tree), {
        nextSteps: [],
      });
    }),
);

test('a backend whose service a person changed gets a next step with the keys, and the database moves', async () => {
  const tree = await before();
  restoreWatchWithoutCompileCache(tree);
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
    /^move-local-postgres-to-compose: compose\.yml has no service backend as node-app writes it .*"CONNECTION_STRING":"\$\{BACKEND_CONNECTION_STRING:-postgresql:\/\/postgres:\$\{POSTGRES_PASSWORD:-postgres\}@database:5432\/acme\}"/,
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
