import type { Config } from 'eslint/config';

/**
 * The community rules that zukhruf/base and zukhruf/tests do not turn on yet,
 * because this workspace still has findings of theirs (#9839, docs/adr/0034).
 * The list only gets shorter: a commit fixes every finding of a rule here and
 * deletes its line, which turns the rule on as an error with the options that
 * its config already gives it.
 */
export const OFF_LIST: ReadonlySet<string> = new Set([
  '@typescript-eslint/await-thenable',
  '@typescript-eslint/no-base-to-string',
  '@typescript-eslint/no-confusing-void-expression',
  '@typescript-eslint/no-dynamic-delete',
  '@typescript-eslint/no-explicit-any',
  '@typescript-eslint/no-extraneous-class',
  '@typescript-eslint/no-generated-empty-object-type',
  '@typescript-eslint/no-invalid-void-type',
  '@typescript-eslint/no-meaningless-void-operator',
  '@typescript-eslint/no-non-null-assertion',
  '@typescript-eslint/no-redundant-type-constituents',
  '@typescript-eslint/no-unnecessary-condition',
  '@typescript-eslint/no-unnecessary-type-arguments',
  '@typescript-eslint/no-unnecessary-type-assertion',
  '@typescript-eslint/no-unnecessary-type-conversion',
  '@typescript-eslint/no-unnecessary-type-parameters',
  '@typescript-eslint/no-unsafe-argument',
  '@typescript-eslint/no-unsafe-assignment',
  '@typescript-eslint/no-unsafe-call',
  '@typescript-eslint/no-unsafe-class-instance-assignment',
  '@typescript-eslint/no-unsafe-enum-comparison',
  '@typescript-eslint/no-unsafe-member-access',
  '@typescript-eslint/no-unsafe-return',
  '@typescript-eslint/no-useless-constructor',
  '@typescript-eslint/prefer-nullish-coalescing',
  '@typescript-eslint/prefer-optional-chain',
  '@typescript-eslint/prefer-promise-reject-errors',
  '@typescript-eslint/require-array-sort-compare',
  '@typescript-eslint/restrict-plus-operands',
  '@typescript-eslint/restrict-template-expressions',
  '@typescript-eslint/strict-boolean-expressions',
  '@typescript-eslint/strict-void-return',
  '@typescript-eslint/unbound-method',
  '@typescript-eslint/unified-signatures',
  '@typescript-eslint/use-unknown-in-catch-callback-variable',
  'node-test/consistent-test-context-name',
  'node-test/no-assert-throws-call',
  'node-test/no-assert-throws-multiple-statements',
  'node-test/no-async-fn-without-await',
  'node-test/no-compound-assertion',
  'node-test/no-conditional-assertion',
  'node-test/no-constant-assertion',
  'node-test/no-import-test-files',
  'node-test/no-incorrect-deep-equal',
  'node-test/no-useless-assertion',
  'node-test/prefer-assert-throws',
  'node-test/prefer-equality-assertion',
  'node-test/valid-describe-callback',
  'regexp/no-contradiction-with-assertion',
  'regexp/no-dupe-disjunctions',
  'regexp/no-obscure-range',
  'regexp/no-super-linear-backtracking',
  'regexp/no-unused-capturing-group',
  'regexp/optimal-quantifier-concatenation',
  'regexp/prefer-d',
  'regexp/prefer-w',
  'regexp/use-ignore-case',
]);

/**
 * `config` without the rules of the off list. They are left out, not set to
 * `off`, so a host that turned one on in a block before zukhruf's keeps it.
 */
export function withoutOffList(config: Config): Config {
  if (config.rules === undefined) return config;
  return {
    ...config,
    rules: Object.fromEntries(
      Object.entries(config.rules).filter(([rule]) => !OFF_LIST.has(rule)),
    ),
  };
}
