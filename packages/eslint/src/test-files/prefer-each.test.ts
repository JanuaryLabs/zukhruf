import { test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './prefer-each.ts';

const NODE_TEST = `import { describe, it, suite, test } from 'node:test';\n`;
const LOOP = `for (const row of rows) {\n  test(row, () => {});\n}`;

test('prefer-each reports a loop outside a test case that declares a test or a suite, once, and the innermost of nested loops', () => {
  typescriptRuleTester().run('prefer-each', rule, {
    valid: [],
    invalid: [
      `for (const [name, fusion] of fusions) {\n  test(name, () => {});\n}`,
      `for (let index = 0; index < 3; index++) {\n  it(String(index), () => {});\n}`,
      `for (const key in table) {\n  suite(key, () => {});\n}`,
      `for (const row of rows) {\n  test.only(row, () => {});\n}`,
      `for (const row of rows) {\n  describe(row, () => {\n    test('a', () => {});\n    test('b', () => {});\n  });\n}`,
      `for (const row of rows) {\n  void test.each(row.cases, (item) => test(item, () => {}));\n}`,
      `for (const row of rows) {\n  test.each(row.cases)('x', () => {});\n}`,
      `rows.forEach((row) => {\n  test(row, () => {});\n});`,
      `rows.map((row) => test(row, () => {}));`,
    ]
      .map((code) => ({
        code: NODE_TEST + code,
        errors: [{ messageId: 'preferEach', line: 2 }],
      }))
      .concat([
        {
          code: `${NODE_TEST}describe('x', () => {\n  for (const row of rows) {\n    test.skip(row, () => {});\n  }\n});`,
          errors: [{ messageId: 'preferEach', line: 3 }],
        },
        {
          code: `${NODE_TEST}for (const a of as) {\n  for (const b of bs) {\n    test(a + b, () => {});\n  }\n}`,
          errors: [{ messageId: 'preferEach', line: 3 }],
        },
      ]),
  });
});

test('prefer-each reports a loop over a test() that is imported from node:test, vitest or @zukhruf/parameterized-test', () => {
  typescriptRuleTester().run('prefer-each', rule, {
    valid: [],
    invalid: [
      `import { test } from 'node:test';\n`,
      `import test from 'node:test';\n`,
      `import { test } from 'vitest';\n`,
      `import { test } from '@zukhruf/parameterized-test';\n`,
    ].map((statement) => ({
      code: statement + LOOP,
      errors: [{ messageId: 'preferEach', line: 2 }],
    })),
  });
});

test('prefer-each passes a loop over a test() that is not of these runners', () => {
  typescriptRuleTester().run('prefer-each', rule, {
    valid: [
      `import { test } from 'claude-code/testing';\n${LOOP}`,
      `import { test } from './fixture.ts';\n${LOOP}`,
      LOOP,
    ],
    invalid: [],
  });
});

test('prefer-each passes test.each, a loop inside a test case, and a loop that declares no test', () => {
  typescriptRuleTester().run('prefer-each', rule, {
    valid: [
      `void test.each(rows, (row) => test(\`case \${row}\`, () => {}));`,
      `void suite.each(rows, (row) => suite(row, () => { test('x', () => {}); }));`,
      `test('x', () => {\n  for (const row of rows) {\n    assert.ok(row);\n  }\n});`,
      `test('x', async (t) => {\n  for (const row of rows) {\n    await t.test(row, () => {});\n  }\n});`,
      `test('x', async () => {\n  for (const row of rows) {\n    await test(row, () => {});\n  }\n});`,
      `test.skip('x', async () => {\n  for (const row of rows) {\n    await test(row, () => {});\n  }\n});`,
      `it('x', () => {\n  rows.forEach((row) => assert.ok(row));\n});`,
      `for (const test of tests) {\n  test.run();\n}`,
      `for (const row of rows) {\n  check(row);\n}`,
      `const cases = rows.map((row) => ({ ...row, at: 0 }));`,
      `items.forEach((item) => {\n  process(item);\n});`,
      `for (const row of rows) {\n  object.test(row, () => {});\n}`,
    ].map((code) => NODE_TEST + code),
    invalid: [],
  });
});
