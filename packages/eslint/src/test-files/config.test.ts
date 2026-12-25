import assert from 'node:assert/strict';
import { basename } from 'node:path';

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
  'no-own-test-timeout',
  'no-own-wait-limit',
  'no-process-env-write',
  'no-serial-tests',
  'no-sleep',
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
      'tests/prefer-each',
      'tests/no-tabular-test',
      'tests/no-current-date',
      'tests/no-sleep',
      'node-test/require-throws-expectation',
    ],
    (rule) =>
      test(`the tests config turns ${rule} on as an error for a test file`, async () => {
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
        const entry = isRecord(rules) ? rules[rule] : undefined;
        assert.deepEqual(entry, [2]);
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
          'globals.d.ts': `declare function beforeEach(hook: () => void): void;\n`,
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

  void test.each(
    [
      {
        form: 'assert.rejects with no expected error',
        call: `await assert.rejects(Promise.reject(new Error('late')));`,
        expected: [
          {
            file: 'sum.test.ts',
            ruleId: 'node-test/require-throws-expectation',
          },
        ],
      },
      {
        form: 'assert.throws with no expected error',
        call: `assert.throws(() => JSON.parse('{'));`,
        expected: [
          {
            file: 'sum.test.ts',
            ruleId: 'node-test/require-throws-expectation',
          },
        ],
      },
      {
        form: 'assert.throws that names its error',
        call: `assert.throws(() => JSON.parse('{'), SyntaxError);`,
        expected: [],
      },
    ],
    ({ form, call, expected }) =>
      test(`${form} in a test of @zukhruf/parameterized-test gives ${expected.length} findings, and the same call in shipped source gives none`, async () => {
        // Arrange
        const source = [
          `import assert from 'node:assert/strict';`,
          `import { test } from '@zukhruf/parameterized-test';`,
          `test('sum', async () => { ${call} });`,
          '',
        ].join('\n');
        await using workspace = await fixtureWorkspace({
          'nx.json': '{}',
          'tsconfig.json': JSON.stringify({
            compilerOptions: { strict: true, noEmit: true, types: [] },
            include: ['**/*.ts'],
          }),
          'eslint.config.mjs': fixtureConfig(
            `{ plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/tests'] }`,
          ),
          'src/sum.test.ts': source,
          'src/sum.ts': source,
        });

        // Act
        const findings = await lint(workspace.root, ['src']);

        // Assert
        assert.deepEqual(
          findings
            .filter(({ ruleId }) => ruleId?.startsWith('node-test/'))
            .map(({ file, ruleId }) => ({ file: basename(file), ruleId })),
          expected,
        );
      }),
  );

  test('a test imports the harness of a test/ folder with no finding, and the import of a test file there is reported once, also with a query', async () => {
    // Arrange
    const importing = (specifier: string) =>
      [
        `import { test } from 'node:test';`,
        `import { check } from '${specifier}';`,
        `test('sum', () => { check(); });`,
        '',
      ].join('\n');
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'eslint.config.mjs': fixtureConfig(
        `{ plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/tests'] }`,
      ),
      'test/folder.test.js': importing('./stack.js'),
      'test/nested.test.js': importing('./testing/stack.js'),
      'test/name.test.js': importing('./stack-test.js'),
      'src/beside.test.js': importing('../test/stack.js'),
      'test/test-file.test.js': importing('./folder.test.js'),
      'test/raw.test.js': importing('./folder.test.js?raw'),
    });

    // Act
    const findings = await lint(workspace.root, ['src', 'test']);

    // Assert
    assert.deepEqual(
      findings.map(({ file, ruleId, line }) => ({
        file: basename(file),
        ruleId,
        line,
      })),
      [
        {
          file: 'raw.test.js',
          ruleId: 'zukhruf/no-test-file-import',
          line: 2,
        },
        {
          file: 'test-file.test.js',
          ruleId: 'zukhruf/no-test-file-import',
          line: 2,
        },
      ],
    );
  });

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
