import assert from 'node:assert/strict';

import { type Tree, formatFiles } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { addLines } from '../../generators/add-lines.ts';
import prismaGenerator, {
  type PrismaOptions,
} from '../../generators/prisma/generator.ts';
import {
  changes,
  generatedFile,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import {
  type FormerPackage,
  restoreComposeDev,
} from '../../testing/restore-compose-dev.ts';
import groupPrismaClientsAndQuoteDatabase from './group-prisma-clients-and-quote-database.ts';

const composePath = 'compose.dev.yml';
const db: PrismaOptions = { directory: 'packages/db' };
const evidenceDb: PrismaOptions = {
  directory: 'packages/evidence-db',
  database: 'evidence',
};

const formerPackages: Record<string, FormerPackage> = {
  'packages/db': { root: 'packages/db', name: '@acme/db', database: 'acme' },
  'packages/evidence-db': {
    root: 'packages/evidence-db',
    name: '@acme/evidence-db',
    database: 'evidence',
  },
};

/** The workspace that prisma 0.8.842 wrote, the last one with a compose.dev.yml. */
async function workspaceOf842(
  tree: Tree,
  packages: PrismaOptions[],
): Promise<void> {
  for (const options of packages) await prismaGenerator(tree, options);
  const [first, ...others] = packages.flatMap(
    ({ directory }) => formerPackages[directory] ?? [],
  );
  if (first === undefined) throw new Error('No package was given.');
  restoreComposeDev(tree, first, ...others);
  await formatFiles(tree);
}

/** The whole compose.dev.yml that the releases up to 0.8.762 wrote for @acme/db. */
const formerCompose = `# The local Postgres of development, which @zukhruf/nx:prisma writes. \`nx run
# @acme/db:up\` starts it and applies the migrations, and the serve
# target of a wired backend runs up first. It listens on 127.0.0.1 only; the
# deployed stack runs its own Postgres, of the same image.
services:
  database:
    image: postgres:18-alpine
    ports:
      - '127.0.0.1:5432:5432'
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: acme
    # Postgres 18 keeps its data in a folder of its major version under
    # /var/lib/postgresql, so the volume holds the parent folder.
    volumes:
      - database:/var/lib/postgresql
    # up waits for this check before it applies the migrations.
    healthcheck:
      test: ['CMD', 'pg_isready', '-U', 'postgres', '-d', 'acme']
      interval: 2s
      timeout: 5s
      retries: 15
    restart: unless-stopped

volumes:
  database:
`;

/**
 * A workspace as the releases up to 0.8.762 wrote it. They appended the ignore
 * line of each db package with addLines, and today's generator keeps a line
 * that is there.
 */
async function formerWorkspace(...packages: PrismaOptions[]): Promise<Tree> {
  const tree = await initializedTree();
  for (const { directory } of packages)
    addLines(tree, '.gitignore', `${directory}/src/prisma\n`);
  await workspaceOf842(tree, packages);
  tree.write(composePath, formerCompose);
  return tree;
}

void test.each(
  [
    { count: 'one db package', packages: [db] },
    { count: 'two db packages', packages: [db, evidenceDb] },
  ],
  ({ count, packages }) =>
    test(`a former workspace with ${count} becomes, file for file, what prisma 0.8.842 wrote`, async () => {
      const today = generatorTree();
      await workspaceOf842(today, packages);
      const tree = await formerWorkspace(...packages);
      assert.notDeepEqual(changes(tree), changes(today));

      const { nextSteps } = await groupPrismaClientsAndQuoteDatabase(tree);

      assert.deepEqual(changes(tree), changes(today));
      assert.deepEqual(nextSteps, []);
    }),
);

test('a repo whose Prettier asks for double quotes ends, file for file, where a run of prisma 0.8.842 ended', async () => {
  const tree = generatorTree();
  tree.write('.prettierrc', '{ "singleQuote": false }\n');
  await workspaceOf842(tree, [db]);
  const today = changes(tree);
  const compose = generatedFile(tree, composePath);
  assert.match(compose, /POSTGRES_DB: "acme"/);
  tree.write(composePath, compose.replace('DB: "acme"', 'DB: acme'));

  const { nextSteps } = await groupPrismaClientsAndQuoteDatabase(tree);

  assert.deepEqual(changes(tree), today);
  assert.deepEqual(nextSteps, []);
});

test('a second run writes nothing', async () => {
  const tree = await formerWorkspace(db, evidenceDb);
  await groupPrismaClientsAndQuoteDatabase(tree);
  const first = changes(tree);

  const { nextSteps } = await groupPrismaClientsAndQuoteDatabase(tree);

  assert.deepEqual(changes(tree), first);
  assert.deepEqual(nextSteps, []);
});

test('a repo with no db package gets no change', async () => {
  const tree = await initializedTree();
  addLines(tree, '.gitignore', 'packages/db/src/prisma\n');
  tree.write(composePath, formerCompose);
  const before = changes(tree);

  const { nextSteps } = await groupPrismaClientsAndQuoteDatabase(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

test('an ignore line under a heading of the repo stays, and the line of the other package moves', async () => {
  const tree = await formerWorkspace(db, evidenceDb);
  tree.write(
    '.gitignore',
    `# Generated code
apps/web/src/routeTree.gen.ts
packages/db/src/prisma

# Editors and operating systems
.DS_Store
packages/evidence-db/src/prisma
.vitest
`,
  );

  await groupPrismaClientsAndQuoteDatabase(tree);

  assert.equal(
    generatedFile(tree, '.gitignore'),
    `# Generated code
apps/web/src/routeTree.gen.ts
packages/db/src/prisma

# Editors and operating systems
.DS_Store
.vitest

# The Prisma clients that the generate targets write
packages/evidence-db/src/prisma
`,
  );
});

test('an ignore line under no heading, below a section of the repo, moves under the heading', async () => {
  const tree = await formerWorkspace(db);
  tree.write(
    '.gitignore',
    `# Generated code
apps/web/src/routeTree.gen.ts

packages/db/src/prisma
`,
  );

  await groupPrismaClientsAndQuoteDatabase(tree);

  assert.equal(
    generatedFile(tree, '.gitignore'),
    `# Generated code
apps/web/src/routeTree.gen.ts

# The Prisma clients that the generate targets write
packages/db/src/prisma
`,
  );
});

test('a db package without an ignore line gets none', async () => {
  const tree = await formerWorkspace(db);
  const ignored = '# Generated code\n**/src/prisma\n';
  tree.write('.gitignore', ignored);

  await groupPrismaClientsAndQuoteDatabase(tree);

  assert.equal(generatedFile(tree, '.gitignore'), ignored);
});

test('only the database name of compose.dev.yml changes, also when it is null and the layout is odd', async () => {
  const tree = await formerWorkspace(db);
  const compose = (name: string) => `services:
    database:
          image:   postgres:18-alpine   # the one of production
          environment: { POSTGRES_USER: postgres,   POSTGRES_DB:   ${name}   }


    redis: {image: "redis:8-alpine", environment: {POSTGRES_DB: other}}`;
  tree.write(composePath, compose('null'));

  const { nextSteps } = await groupPrismaClientsAndQuoteDatabase(tree);

  assert.equal(generatedFile(tree, composePath), compose(`'null'`));
  assert.deepEqual(nextSteps, []);
});

void test.each(
  [
    {
      form: 'no database service',
      compose: 'services:\n  redis:\n    image: redis:8-alpine\n',
      reason: /compose\.dev\.yml has no service "database" with the image/,
    },
    {
      form: 'another image',
      compose: formerCompose.replace('postgres:18-alpine', 'postgis/postgis'),
      reason: /compose\.dev\.yml has no service "database" with the image/,
    },
    {
      form: 'no POSTGRES_DB',
      compose: formerCompose.replace('      POSTGRES_DB: acme\n', ''),
      reason:
        /compose\.dev\.yml has a service "database" with no plain POSTGRES_DB value in its environment map/,
    },
    {
      form: 'an empty POSTGRES_DB, which Compose takes from the shell',
      compose: formerCompose.replace('POSTGRES_DB: acme', 'POSTGRES_DB:'),
      reason:
        /compose\.dev\.yml has a service "database" with no plain POSTGRES_DB value in its environment map/,
    },
    {
      form: 'a variable as the database name',
      compose: formerCompose.replace('DB: acme', 'DB: ${DB:-acme}'),
      reason: /takes POSTGRES_DB from the variable \$\{DB:-acme\}/,
    },
    {
      form: 'a POSTGRES_DB of ~, the null that Compose takes from the shell',
      compose: formerCompose.replace('DB: acme', 'DB: ~'),
      reason:
        /compose\.dev\.yml has a service "database" with no plain POSTGRES_DB value in its environment map/,
    },
    {
      form: 'an alias as the database name',
      compose: formerCompose
        .replace('USER: postgres', 'USER: &name postgres')
        .replace('DB: acme', 'DB: *name'),
      reason:
        /compose\.dev\.yml has a service "database" with no plain POSTGRES_DB value in its environment map/,
    },
    {
      form: 'text that is not YAML',
      compose: `${formerCompose}  - [\n`,
      reason: /compose\.dev\.yml is not one valid YAML document/,
    },
  ],
  ({ form, compose, reason }) =>
    test(`a compose.dev.yml with ${form} gets no edit, and a next step says why`, async () => {
      const tree = await formerWorkspace(db);
      tree.write(composePath, compose);

      const { nextSteps } = await groupPrismaClientsAndQuoteDatabase(tree);

      assert.equal(generatedFile(tree, composePath), compose);
      assert.equal(nextSteps.length, 1);
      assert.match(nextSteps[0] ?? '', reason);
    }),
);

test('a database name in double quotes stays, with no next step', async () => {
  const tree = await formerWorkspace(db);
  const compose = formerCompose.replace('DB: acme', 'DB: "acme"');
  tree.write(composePath, compose);

  const { nextSteps } = await groupPrismaClientsAndQuoteDatabase(tree);

  assert.equal(generatedFile(tree, composePath), compose);
  assert.deepEqual(nextSteps, []);
});

test('a repo with no .gitignore gets none', async () => {
  const tree = await formerWorkspace(db);
  tree.delete('.gitignore');

  await groupPrismaClientsAndQuoteDatabase(tree);

  assert.equal(tree.exists('.gitignore'), false);
});

test('a repo with no compose.dev.yml gets none', async () => {
  const tree = await formerWorkspace(db);
  tree.delete(composePath);

  const { nextSteps } = await groupPrismaClientsAndQuoteDatabase(tree);

  assert.equal(tree.exists(composePath), false);
  assert.deepEqual(nextSteps, []);
});
