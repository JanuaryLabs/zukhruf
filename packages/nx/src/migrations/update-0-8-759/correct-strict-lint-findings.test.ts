import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import authGenerator from '../../generators/auth/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import { backendToday } from '../../testing/backend-today.ts';
import { changes, generatedFile } from '../../testing/generator-tree.ts';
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

function replaceText(
  tree: Tree,
  path: string,
  text: string,
  replacement: string,
): void {
  const content = generatedFile(tree, path);
  assert.ok(content.includes(text), `${path} has no ${text}`);
  tree.write(path, content.replace(text, replacement));
}

/** A workspace as the generators wrote it before #10109. */
async function workspaceBefore(): Promise<Tree> {
  const tree = await workspaceToday();
  for (const [path, now, before] of texts) replaceText(tree, path, now, before);
  return tree;
}

test('a workspace with the refused lines gets each file that the generators write now, also with no sdk-it.config.ts', async () => {
  const expected = await workspaceToday();
  const tree = await workspaceBefore();
  for (const each of [expected, tree]) {
    each.delete('apps/backend/sdk-it.config.ts');
    // auth writes a random secret in it.
    each.delete('apps/backend/.env');
  }

  const { nextSteps } = await correctStrictLintFindings(tree);

  assert.deepEqual(changes(tree), changes(expected));
  assert.deepEqual(nextSteps, []);
});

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

void test.each(
  [
    [
      'routes that take a second argument',
      appPath,
      "route.default(app.basePath('/api'));",
      "route.default(app.basePath('/api'), services);",
    ],
    [
      'an app with types of its own',
      appPath,
      'const app = new Hono();',
      'const app = new Hono<Env>();',
    ],
    [
      'a name api that is taken',
      appPath,
      'const app = new Hono();\n',
      "const app = new Hono();\nconst api = 'v1';\n",
    ],
    [
      'a PORT that env.ts gives no default',
      'apps/backend/src/env.ts',
      "z.string().optional().default('3000')",
      'z.string().optional()',
      serverPath,
    ],
    [
      'another fallback of PORT',
      serverPath,
      "process.env.PORT ?? '3000'",
      "process.env.PORT ?? '8080'",
    ],
    [
      'a longer compound assertion',
      appTestPath,
      "  assert.ok(typeof body === 'object' && body !== null && 'cause' in body);\n",
      `  assert.ok(
    typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      'cause' in body,
  );
`,
    ],
    [
      'a createPrisma with another option',
      cliPath,
      "    connectionString: process.env.CONNECTION_STRING ?? '',\n",
      "    connectionString: process.env.CONNECTION_STRING ?? '',\n    log: [],\n",
    ],
    [
      'a prisma.config.ts with no shadow database',
      prismaPath,
      `    shadowDatabaseUrl: process.env.SHADOW_CONNECTION_STRING
      ? env('SHADOW_CONNECTION_STRING')
      : undefined,
`,
      '',
    ],
  ] as const,
  ([title, path, text, replacement, refusedPath = path]) =>
    test(`${title}: the file stays, and a next step names it`, async () => {
      const tree = await workspaceBefore();
      replaceText(tree, path, text, replacement);
      const before = generatedFile(tree, refusedPath);

      const { nextSteps } = await correctStrictLintFindings(tree);

      assert.equal(generatedFile(tree, refusedPath), before);
      assert.equal(nextSteps.length, 1);
      assert.match(
        nextSteps[0] ?? '',
        new RegExp(
          `^correct-strict-lint-findings: ${RegExp.escape(refusedPath)} `,
        ),
      );
    }),
);
