import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import zukhruf from '../plugin.ts';
import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint, printConfig } from '../testing/run-eslint.ts';
import { isRecord } from '../unknown-values.ts';

// The rules of the namespace `tests` (docs/adr/0028).
const TEST_FILE_RULES = [
  'no-assert-in-retry-until-ready',
  'no-catch-all-msw-handler',
  'no-current-date',
  'no-direct-msw-server',
  'no-global-test-mock',
  'no-monkey-patch',
  'no-own-module-mock',
  'no-own-wait-limit',
  'no-process-env-write',
  'no-serial-tests',
  'no-short-test-timeout',
  'no-sleep-poll-loop',
  'no-tabular-test',
  'no-test-lifecycle-hooks',
  'no-timer-race',
  'no-wall-clock-bound',
  'one-test-runner',
  'prefer-each',
];

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('config', () => {
  void test.each(
    [
      { rule: 'prefer-each', as: 'an error', severity: 2 },
      { rule: 'no-tabular-test', as: 'an error', severity: 2 },
      { rule: 'no-current-date', as: 'a warning', severity: 1 },
    ],
    ({ rule, as, severity }) =>
      test(`the tests config turns ${rule} on as ${as} for a test file`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          'nx.json': '{}',
          'tsconfig.json': JSON.stringify({
            compilerOptions: { strict: true, noEmit: true, types: [] },
            include: ['**/*.ts'],
          }),
          'eslint.config.mjs': fixtureConfig(
            `{ plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/tests'] }`,
          ),
          'src/sum.test.ts': `export {};\n`,
        });

        // Act
        const config = await printConfig(workspace.root, 'src/sum.test.ts');

        // Assert
        const rules = isRecord(config) ? config['rules'] : undefined;
        const entry = isRecord(rules) ? rules[`tests/${rule}`] : undefined;
        assert.deepEqual(entry, [severity]);
      }),
  );

  void test.each(
    [
      {
        way: 'by name',
        config: `{ plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/tests'] }`,
      },
      {
        way: 'as zukhruf.configs',
        config: `...zukhruf.configs['base'], ...zukhruf.configs['tests']`,
      },
    ],
    ({ way, config }) =>
      test(`a host that takes the tests config ${way} gets a finding of a test file under tests/, with no plugin of its own for it`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          'nx.json': '{}',
          'tsconfig.json': JSON.stringify({
            compilerOptions: { strict: true, noEmit: true, types: [] },
            include: ['**/*.ts'],
          }),
          'eslint.config.mjs': fixtureConfig(config),
          'src/sum.test.ts': 'beforeEach(() => {});\nexport {};\n',
        });

        // Act
        const findings = await lint(workspace.root, ['src']);

        // Assert
        assert.deepEqual(
          findings
            .map(({ ruleId }) => ruleId)
            .filter((id) => id?.includes('/')),
          ['tests/no-test-lifecycle-hooks'],
        );
      }),
  );

  test('the zukhruf plugin holds no rule of the tests namespace, and it keeps no-vitest-globals, which reads config files', () => {
    // Act
    const names = Object.keys(zukhruf.rules);

    // Assert
    assert.deepEqual(
      names.filter((name) => TEST_FILE_RULES.includes(name)),
      [],
    );
    assert.ok(names.includes('no-vitest-globals'));
  });
});
