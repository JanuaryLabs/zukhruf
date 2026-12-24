import assert from 'node:assert/strict';
import { relative } from 'node:path';
import { describe, test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

const BLACK_BOX_RULES = [
  'tests/no-app-code-import',
  'tests/no-backing-service-import',
];

const REACHES_INSIDE = [
  `export * from '../env.ts';`,
  `export * from 'pg';`,
  '',
].join('\n');

/** The findings of the two rules, as `<file> <rule>`, in a workspace whose files all reach inside the app. */
async function findingsIn(files: readonly string[], config: string) {
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, types: [] },
      include: ['**/*.ts'],
    }),
    'eslint.config.mjs': fixtureConfig(config),
    ...Object.fromEntries(files.map((file) => [file, REACHES_INSIDE])),
  });
  return (await lint(workspace.root, ['apps']))
    .filter(({ ruleId }) => ruleId !== null && BLACK_BOX_RULES.includes(ruleId))
    .map(({ file, ruleId }) => `${relative(workspace.root, file)} ${ruleId}`)
    .toSorted();
}

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('black-box-tests', () => {
  test('a host that puts the config on the files of its server gets findings in the tests of the server, and none in its source, its harness or the tests of another app', async () => {
    // Act
    const findings = await findingsIn(
      [
        'apps/server/src/orders.test.ts',
        'apps/server/src/orders.ts',
        'apps/server/testing/stack.ts',
        'apps/server/testing/stack.test.ts',
        'apps/server/src/testing/billing.test.ts',
        'apps/web/src/button.test.ts',
      ],
      `[
        { plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/tests'] },
        { files: ['apps/server/**/*.ts'], extends: [zukhruf.configs['black-box-tests']] },
      ]`,
    );

    // Assert
    assert.deepEqual(findings, [
      'apps/server/src/orders.test.ts tests/no-app-code-import',
      'apps/server/src/orders.test.ts tests/no-backing-service-import',
    ]);
  });

  test('the tests config alone reports neither rule', async () => {
    // Act
    const findings = await findingsIn(
      ['apps/server/src/orders.test.ts'],
      `{ plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/tests'] }`,
    );

    // Assert
    assert.deepEqual(findings, []);
  });
});
