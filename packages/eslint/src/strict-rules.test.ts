import assert from 'node:assert/strict';
import { basename } from 'node:path';

import nodeTest from 'eslint-node-test';
import regexp from 'eslint-plugin-regexp';
import tseslint from 'typescript-eslint';

import { describe, test } from '@zukhruf/parameterized-test';

import { OFF_LIST } from './off-list.ts';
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
  test('in a TypeScript test file, each rule of the strict, regexp and node-test sets is an error, except the off list and the rules that are off for good', async () => {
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
    assert.deepEqual(
      new Set(notAnError),
      new Set([...OFF_LIST, ...OFF_FOR_GOOD]),
    );
    assert.deepEqual(
      notAnError.filter((rule) => (severity.get(rule) ?? 0) !== 0),
      [],
    );
  });

  test('base reports a type-aware finding of the strict set, and passes an async function with no await', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': fixtureConfig(PRESETS),
      'src/remove.ts': [
        `export function drop(values: string[]): void {`,
        `  delete values[0];`,
        `}`,
        ``,
      ].join('\n'),
      'src/load.ts': [
        `export async function load(): Promise<number> {`,
        `  return 1;`,
        `}`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(
      findings.map(({ file, ruleId }) => ({ file: basename(file), ruleId })),
      [{ file: 'remove.ts', ruleId: '@typescript-eslint/no-array-delete' }],
    );
  });

  void test.each(['src/parse.ts', 'src/parse.js'], (file) =>
    test(`base reports eval, a RegExp built from a literal and a useless flag, which its plugin only warns on, in ${basename(file)}`, async () => {
      // Arrange
      await using workspace = await fixtureWorkspace({
        'nx.json': '{}',
        'tsconfig.json': tsconfig,
        'eslint.config.mjs': fixtureConfig(PRESETS),
        [file]: [
          `eval('1');`,
          `export const digits = new RegExp('[0-9]', 'u');`,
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

  test('tests reports a test that runs alone, and passes a suite that a condition skips and a test with no assertion', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': fixtureConfig(PRESETS),
      'src/only.test.js': [
        `import { test } from 'node:test';`,
        `import { check } from './check.js';`,
        `test.only('alone', () => { check(); });`,
        ``,
      ].join('\n'),
      'src/skipped.test.js': [
        `import { describe, test } from 'node:test';`,
        `import { check, hasDocker } from './check.js';`,
        `describe('docker', { skip: !hasDocker }, () => {`,
        `  test('runs', () => { check(); });`,
        `});`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(
      findings.map(({ file, ruleId }) => ({ file: basename(file), ruleId })),
      [{ file: 'only.test.js', ruleId: 'node-test/no-only-test' }],
    );
  });

  test('a host that turned a rule of the off list on before the presets keeps it on', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': fixtureConfig(
        `{
           files: ['**/*.ts'],
           rules: { '@typescript-eslint/restrict-template-expressions': 'error' },
         },
         ${PRESETS}`,
      ),
      'src/label.ts': 'export {};\n',
    });

    // Act
    const severity = await severities(workspace.root, 'src/label.ts');

    // Assert
    assert.equal(
      severity.get('@typescript-eslint/restrict-template-expressions'),
      2,
    );
  });

  test('while no-explicit-any and no-non-null-assertion are on the off list, base keeps them off over a preset that warns on them, as the TypeScript preset of Nx does', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': fixtureConfig(
        `{
           files: ['**/*.ts'],
           rules: {
             '@typescript-eslint/no-explicit-any': 'warn',
             '@typescript-eslint/no-non-null-assertion': 'warn',
           },
         },
         ${PRESETS}`,
      ),
      'src/first.ts': [
        `export const first = (values: any[]): unknown => values.at(0)!;`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(
      findings.filter(({ ruleId }) => ruleId !== null && OFF_LIST.has(ruleId)),
      [],
    );
  });
});
