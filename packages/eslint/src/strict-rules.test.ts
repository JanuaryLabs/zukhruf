import assert from 'node:assert/strict';
import { basename } from 'node:path';

import nodeTest from 'eslint-node-test';
import regexp from 'eslint-plugin-regexp';
import tseslint from 'typescript-eslint';

import { describe, test } from '@zukhruf/parameterized-test';

import { fixtureWorkspace } from './testing/fixture-workspace.ts';
import { fixtureConfig, lint, printConfig } from './testing/run-eslint.ts';
import { isRecord } from './unknown-values.ts';

const tsconfig = JSON.stringify({
  compilerOptions: {
    strict: true,
    noEmit: true,
    target: 'esnext',
    module: 'nodenext',
    types: [],
  },
  include: ['**/*.ts'],
});

const PRESETS = `{ plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/tests'] }`;

/** The rules that zukhruf leaves off for good, with their reasons in docs/adr/0034 or beside the rule. */
const OFF_FOR_GOOD = [
  '@typescript-eslint/no-unnecessary-type-parameters',
  '@typescript-eslint/no-unsafe-enum-assignment',
  '@typescript-eslint/no-unused-vars',
  '@typescript-eslint/require-await',
  'node-test/no-import-test-files',
  'node-test/no-skip-test',
  'node-test/prefer-context-mock',
  'node-test/prefer-test-context-assert',
  'node-test/require-assertion',
];

/** The severity that ESLint computes for each rule of `file`: 0, 1 or 2. */
async function severities(
  root: string,
  file: string,
): Promise<Map<string, unknown>> {
  const config = await printConfig(root, file);
  const rules = isRecord(config) ? config['rules'] : undefined;
  if (!isRecord(rules)) throw new Error('ESLint printed no rules.');
  return new Map(
    Object.entries(rules).map(([rule, entry]) => [
      rule,
      Array.isArray(entry) ? entry[0] : entry,
    ]),
  );
}

describe('strict rules', () => {
  test('in a TypeScript test file, each rule of the strict, regexp and node-test sets is an error, except the rules that are off for good', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': fixtureConfig(PRESETS),
      'src/sum.test.ts': 'export {};\n',
    });
    const community = [
      ...tseslint.configs.strictTypeChecked,
      regexp.configs.recommended,
      nodeTest.configs.recommended,
    ].flatMap(({ rules }) =>
      Object.entries(rules ?? {})
        .filter(([, entry]) => entry !== 'off')
        .map(([rule]) => rule),
    );
    const added = [
      'no-eval',
      '@typescript-eslint/strict-void-return',
      '@typescript-eslint/strict-boolean-expressions',
      '@typescript-eslint/require-array-sort-compare',
      '@typescript-eslint/prefer-nullish-coalescing',
      '@typescript-eslint/prefer-optional-chain',
    ];

    // Act
    const severity = await severities(workspace.root, 'src/sum.test.ts');

    // Assert
    const notAnError = [...community, ...added].filter(
      (rule) => severity.get(rule) !== 2,
    );
    assert.deepEqual(new Set(notAnError), new Set(OFF_FOR_GOOD));
    assert.deepEqual(
      notAnError.filter((rule) => (severity.get(rule) ?? 0) !== 0),
      [],
    );
  });

  void test.each(['src/parse.js'], (file) =>
    test(`base reports eval, a RegExp built from a literal and a useless flag, which its plugin only warns on, in ${basename(file)}`, async () => {
      // Arrange
      await using workspace = await fixtureWorkspace({
        'nx.json': '{}',
        'tsconfig.json': tsconfig,
        'eslint.config.mjs': fixtureConfig(PRESETS),
        [file]: [
          `eval('1');`,
          `export const letters = new RegExp('[a-f]', 'u');`,
          `export const one = /1/iu;`,
          ``,
        ].join('\n'),
      });

      // Act
      const findings = await lint(workspace.root, ['src']);

      // Assert
      assert.deepEqual(
        findings.map(({ ruleId, line }) => ({ ruleId, line })),
        [
          { ruleId: 'no-eval', line: 1 },
          { ruleId: 'prefer-regex-literals', line: 2 },
          { ruleId: 'regexp/no-useless-flag', line: 3 },
        ],
      );
    }),
  );
});
