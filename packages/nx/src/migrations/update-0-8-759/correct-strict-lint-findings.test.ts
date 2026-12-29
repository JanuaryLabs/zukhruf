import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import authGenerator from '../../generators/auth/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import { backendToday } from '../../testing/backend-today.ts';
import { changes, generatedFile } from '../../testing/generator-tree.ts';
import { replaceText } from '../../testing/replace-in.ts';
import correctStrictLintFindings from './correct-strict-lint-findings.ts';

const appPath = 'apps/backend/src/app.ts';
const serverPath = 'apps/backend/src/server.ts';
const appTestPath = 'apps/backend/src/app.test.ts';
const cliPath = 'apps/backend/src/auth.cli.ts';
const prismaPath = 'packages/db/prisma.config.ts';

const routesNow = `const api = new Hono();
for (const route of await Promise.all([import('./routes/healthz.route.ts')])) {
  route.default(api);
}
app.route('/api', api);
`;
const routesBefore = `for await (const route of [import('./routes/healthz.route.ts')]) {
  route.default(app.basePath('/api'));
}
`;

/** Each text that the generators write now, and the one that they wrote before #10109. */
const texts = [
  [appPath, routesNow, routesBefore],
  [
    serverPath,
    'Number.parseInt(process.env.PORT, 10)',
    "Number.parseInt(process.env.PORT ?? '3000', 10)",
  ],
  [
    appTestPath,
    `  assert.ok(body instanceof Object);
  assert.ok('cause' in body);
`,
    `  assert.ok(typeof body === 'object' && body !== null && 'cause' in body);
`,
  ],
  [
    cliPath,
    `  prisma: createPrisma({ connectionString: 'postgresql://localhost' }),
`,
    `  prisma: createPrisma({
    connectionString: process.env.CONNECTION_STRING ?? '',
  }),
`,
  ],
  [
    prismaPath,
    `    url:
      (process.env.CONNECTION_STRING ?? '') === ''
        ? undefined
        : env('CONNECTION_STRING'),
    shadowDatabaseUrl:
      (process.env.SHADOW_CONNECTION_STRING ?? '') === ''
        ? undefined
        : env('SHADOW_CONNECTION_STRING'),
`,
    `    url: process.env.CONNECTION_STRING ? env('CONNECTION_STRING') : undefined,
    shadowDatabaseUrl: process.env.SHADOW_CONNECTION_STRING
      ? env('SHADOW_CONNECTION_STRING')
      : undefined,
`,
  ],
] as const;

function workspaceToday(): Promise<Tree> {
  return backendToday(async (tree) => {
    await prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
    });
    await authGenerator(tree, { backend: 'apps/backend', db: 'packages/db' });
  });
}

/** A workspace as the generators wrote it before #10109. */
async function workspaceBefore(): Promise<Tree> {
  const tree = await workspaceToday();
  for (const [path, now, before] of texts) replaceText(tree, path, now, before);
  return tree;
}

test('a second run, and a run on what the generators write now, change nothing', async () => {
  const tree = await workspaceBefore();
  await correctStrictLintFindings(tree);
  const migrated = changes(tree);
  const fresh = await workspaceToday();
  const freshBefore = changes(fresh);

  const { nextSteps: again } = await correctStrictLintFindings(tree);
  const { nextSteps: onFresh } = await correctStrictLintFindings(fresh);

  assert.deepEqual(changes(tree), migrated);
  assert.deepEqual(changes(fresh), freshBefore);
  assert.deepEqual([...again, ...onFresh], []);
});

test('the modules that a person added to the list of app.ts stay in it', async () => {
  const tree = await workspaceBefore();
  const list = `[
  import('./routes/healthz.route.ts'),
  import('./routes/orders.route.ts'),
]`;
  replaceText(tree, appPath, "[import('./routes/healthz.route.ts')]", list);

  const { nextSteps } = await correctStrictLintFindings(tree);

  assert.ok(
    generatedFile(tree, appPath).includes(`const api = new Hono();
for (const route of await Promise.all(${list})) {
  route.default(api);
}
app.route('/api', api);
`),
  );
  assert.deepEqual(nextSteps, []);
});

test('another fallback of PORT: the file stays, and a next step names it', async () => {
  const tree = await workspaceBefore();
  replaceText(
    tree,
    serverPath,
    "process.env.PORT ?? '3000'",
    "process.env.PORT ?? '8080'",
  );
  const before = generatedFile(tree, serverPath);

  const { nextSteps } = await correctStrictLintFindings(tree);

  assert.equal(generatedFile(tree, serverPath), before);
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    new RegExp(`^correct-strict-lint-findings: ${RegExp.escape(serverPath)} `),
  );
});
