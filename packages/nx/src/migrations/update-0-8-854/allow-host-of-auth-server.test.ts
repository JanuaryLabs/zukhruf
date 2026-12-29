import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import authGenerator from '../../generators/auth/generator.ts';
import { backendToday, withDatabase } from '../../testing/backend-today.ts';
import { fileContents } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import allowHostOfAuthServer from './allow-host-of-auth-server.ts';

const before = 'allowedOrigins.map((origin) => new URL(origin).host)';

const withAuth = async (tree: Tree) => {
  await withDatabase(tree);
  await authGenerator(tree, { backend: 'apps/backend', db: 'packages/db' });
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

test('the hosts of a person stay under the comment of the generator', async () => {
  const tree = await backendToday(withAuth);
  restoreHosts(tree);
  replaceIn(tree, 'src/startup.ts', [[before, "['app.example.com']"]]);
  const contents = fileContents(tree);

  const { nextSteps } = await allowHostOfAuthServer(tree);

  assert.deepEqual(nextSteps, []);
  assert.deepEqual(fileContents(tree), contents);
});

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
