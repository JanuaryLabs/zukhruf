import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import authGenerator from '../../generators/auth/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import { backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import allowHostOfAuthServer from './allow-host-of-auth-server.ts';

const path = 'apps/backend/src/startup.ts';
const before = 'allowedOrigins.map((origin) => new URL(origin).host)';

const withDatabase = async (tree: Tree) => {
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
};

const withAuth = async (tree: Tree) => {
  await withDatabase(tree);
  await authGenerator(tree, { backend: 'apps/backend', db: 'packages/db' });
};

const withAuthAndWeb = async (tree: Tree) => {
  await withDatabase(tree);
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await authGenerator(tree, {
    backend: 'apps/backend',
    db: 'packages/db',
    web: 'apps/web',
  });
};

/** Brings startup.ts back to the one of 0.8.853. */
function restoreHosts(tree: Tree): void {
  replaceIn(tree, 'src/startup.ts', [
    [
      `better-auth refuses an empty allowedHosts, and
  // ALLOWED_ORIGINS can be empty, so the host of this server is in the list.
`,
      `better-auth refuses an empty allowedHosts, so
  // ALLOWED_ORIGINS names at least one origin.
`,
    ],
    [
      `[process.env.BETTER_AUTH_URL, ...allowedOrigins].map(
      (url) => new URL(url).host,
    )`,
      before,
    ],
  ]);
}

void test.each(
  [
    { of: 'no web app', stack: withAuth },
    { of: 'a web app', stack: withAuthAndWeb },
  ],
  ({ of, stack }) =>
    test(`the startup.ts of an auth of 0.8.853 with ${of} becomes the one of a fresh workspace, and a second run changes nothing`, async () => {
      const tree = await backendToday(stack);
      const fresh = fileContents(tree);
      restoreHosts(tree);

      const first = await allowHostOfAuthServer(tree);
      const migrated = fileContents(tree);
      const second = await allowHostOfAuthServer(tree);

      assert.deepEqual(first.nextSteps, []);
      assert.deepEqual(migrated, fresh);
      assert.deepEqual(second.nextSteps, []);
      assert.deepEqual(fileContents(tree), migrated);
    }),
);

test('a comment of a person stays, and the hosts move', async () => {
  const tree = await backendToday(withAuth);
  restoreHosts(tree);
  replaceIn(tree, 'src/startup.ts', [
    ['ALLOWED_ORIGINS names at least one origin.', 'ours is never empty.'],
  ]);

  await allowHostOfAuthServer(tree);

  const startup = generatedFile(tree, path);
  assert.match(startup, /ours is never empty\./);
  assert.match(
    startup,
    /\[process\.env\.BETTER_AUTH_URL, \.\.\.allowedOrigins\]/,
  );
});

test('the hosts of a person stay under the comment of the generator', async () => {
  const tree = await backendToday(withAuth);
  restoreHosts(tree);
  replaceIn(tree, 'src/startup.ts', [[before, "['app.example.com']"]]);
  const contents = fileContents(tree);

  const { nextSteps } = await allowHostOfAuthServer(tree);

  assert.deepEqual(nextSteps, []);
  assert.deepEqual(fileContents(tree), contents);
});

void test.each(
  [
    {
      of: 'a renamed parameter',
      hosts: 'allowedOrigins.map((o) => new URL(o).host)',
      layout: (startup: string) => startup,
    },
    {
      of: 'CRLF',
      hosts: before,
      layout: (startup: string) => startup.replaceAll('\n', '\r\n'),
    },
    {
      of: 'tabs',
      hosts: before,
      layout: (startup: string) =>
        startup.replace(/^(?: {2})+/gm, (indent) =>
          '\t'.repeat(indent.length / 2),
        ),
    },
  ],
  ({ of, hosts, layout }) =>
    test(`the hosts of the generator with ${of} stay, and one next step gives the lines to write`, async () => {
      const tree = await backendToday(withAuth);
      restoreHosts(tree);
      replaceIn(tree, 'src/startup.ts', [[before, hosts]]);
      const startup = generatedFile(tree, path);
      tree.write(path, layout(startup));

      const { nextSteps } = await allowHostOfAuthServer(tree);

      // Each file of this tree is new, so formatFiles gives it the layout of Prettier again.
      assert.equal(generatedFile(tree, path), startup);
      assert.equal(nextSteps.length, 1);
      const [step = ''] = nextSteps;
      assert.ok(step.includes(path), step);
      assert.match(
        step,
        /allowedHosts: \[process\.env\.BETTER_AUTH_URL, \.\.\.allowedOrigins\]/,
      );
    }),
);

test('the hosts and the ALLOWED_ORIGINS of a person stay', async () => {
  const tree = await backendToday(withAuth);
  restoreHosts(tree);
  replaceIn(tree, 'src/startup.ts', [
    [before, "['app.example.com']"],
    ['ALLOWED_ORIGINS names at least one origin.', 'we name ours.'],
  ]);
  replaceIn(tree, '.env.example', [
    ['ALLOWED_ORIGINS=\n', 'ALLOWED_ORIGINS=https://app.example.com\n'],
  ]);
  const contents = fileContents(tree);

  const { nextSteps } = await allowHostOfAuthServer(tree);

  assert.deepEqual(nextSteps, []);
  assert.deepEqual(fileContents(tree), contents);
});

test('a backend with no auth stays', async () => {
  const tree = await backendToday(withDatabase);
  const contents = fileContents(tree);

  const { nextSteps } = await allowHostOfAuthServer(tree);

  assert.deepEqual(nextSteps, []);
  assert.deepEqual(fileContents(tree), contents);
});
