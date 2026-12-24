import assert from 'node:assert/strict';
import { relative } from 'node:path';
import { describe, test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

const SERVER_TEST_RULES = [
  'tests/no-app-code-import',
  'tests/no-backing-service-import',
];

const REACHES_INSIDE = [
  `export * from '../env.ts';`,
  `export * from 'pg';`,
  '',
].join('\n');

const manifest = (fields: object) => JSON.stringify({ name: 'app', ...fields });

/** The findings of the two rules, as `<file> <rule>`, with `zukhruf/tests` alone, in a workspace of `manifests` whose `sources` all reach inside the app. */
async function findingsIn(
  manifests: Record<string, string>,
  sources: readonly string[],
) {
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, types: [] },
      include: ['**/*.ts'],
    }),
    'eslint.config.mjs': fixtureConfig(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/tests'] }`,
    ),
    ...manifests,
    ...Object.fromEntries(sources.map((file) => [file, REACHES_INSIDE])),
  });
  return (await lint(workspace.root, [...sources]))
    .filter(
      ({ ruleId }) => ruleId !== null && SERVER_TEST_RULES.includes(ruleId),
    )
    .map(
      ({ file, ruleId }) =>
        `${relative(workspace.root, file)} ${String(ruleId)}`,
    )
    .toSorted();
}

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('the scope of the rules on the tests of a server', () => {
  test('a test of a server app gets both findings, and its source, its harness and its type tests get none', async () => {
    // Act
    const findings = await findingsIn(
      { 'apps/server/package.json': manifest({ dependencies: { hono: '5' } }) },
      [
        'apps/server/src/orders.test.ts',
        'apps/server/src/orders.ts',
        'apps/server/src/testing/billing.test.ts',
        'apps/server/test/orders.test.ts',
        'apps/server/test/stack.ts',
        'apps/server/testing/stack.test.ts',
        'apps/server/testing/stack.ts',
        'apps/server/type-tests/orders.ts',
      ],
    );

    // Assert
    assert.deepEqual(findings, [
      'apps/server/src/orders.test.ts tests/no-app-code-import',
      'apps/server/src/orders.test.ts tests/no-backing-service-import',
      'apps/server/test/orders.test.ts tests/no-app-code-import',
      'apps/server/test/orders.test.ts tests/no-backing-service-import',
    ]);
  });

  test('a test of an app whose manifest lists a web client gets no finding', async () => {
    // Arrange
    const clients = [
      'react-dom',
      'react-native',
      'expo',
      'next',
      'electron',
      'vite',
      '@vitejs/plugin-react',
    ].flatMap((name) =>
      ['dependencies', 'devDependencies'].map((field) => ({ name, field })),
    );

    // Act
    const findings = await findingsIn(
      Object.fromEntries(
        clients.map(({ name, field }, index) => [
          `apps/web-${String(index)}/package.json`,
          manifest({ [field]: { [name]: '1' } }),
        ]),
      ),
      clients.map((_, index) => `apps/web-${String(index)}/src/view.test.ts`),
    );

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a test of a library, and of a project with no folder under apps, gets no finding', async () => {
    // Act
    const findings = await findingsIn(
      {
        'package.json': manifest({}),
        'packages/orders/package.json': manifest({}),
        'packages/apps/package.json': manifest({}),
      },
      [
        'apps/orders.test.ts',
        'packages/apps/src/orders.test.ts',
        'packages/orders/src/orders.test.ts',
      ],
    );

    // Assert
    assert.deepEqual(findings, []);
  });

  test('an app with no package.json of its own takes the dependencies of the workspace root', async () => {
    // Arrange
    const app = { 'apps/server/project.json': '{ "name": "server" }' };
    const source = ['apps/server/src/orders.test.ts'];

    // Act
    const [server, web] = await Promise.all([
      findingsIn({ ...app, 'package.json': manifest({}) }, source),
      findingsIn(
        {
          ...app,
          'package.json': manifest({ devDependencies: { 'react-dom': '19' } }),
        },
        source,
      ),
    ]);

    // Assert
    assert.deepEqual(
      { server, web },
      {
        server: [
          'apps/server/src/orders.test.ts tests/no-app-code-import',
          'apps/server/src/orders.test.ts tests/no-backing-service-import',
        ],
        web: [],
      },
    );
  });
});
