import { test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './prefer-each.ts';

const NODE_TEST = `import { describe, it, suite, test } from 'node:test';\n`;
const loopOver = (declaration: string) =>
  `for (const row of rows) {\n  ${declaration}(row, () => {});\n}`;
const LOOP = loopOver('test');
const loopInside = (callback: string, declaration: string) =>
  `${callback}('x', async () => {\n${loopOver(`await ${declaration}`)}\n});`;

test('prefer-each reports a loop outside a test case that declares a test or a suite, once, and the innermost of nested loops', () => {
  typescriptRuleTester().run('prefer-each', rule, {
    valid: [],
    invalid: [
      `for (const [name, fusion] of fusions) {\n  test(name, () => {});\n}`,
      `for (let index = 0; index < 3; index++) {\n  it(String(index), () => {});\n}`,
      `for (const key in table) {\n  suite(key, () => {});\n}`,
      `for (const row of rows) {\n  test.only(row, () => {});\n}`,
      `for (const row of rows) {\n  test.todo(row);\n}`,
      `for (const row of rows) {\n  describe(row, () => {\n    test('a', () => {});\n    test('b', () => {});\n  });\n}`,
      `for (const row of rows) {\n  void test.each(row.cases, (item) => test(item, () => {}));\n}`,
      `for (const row of rows) {\n  test.each(row.cases)('x', () => {});\n}`,
      `rows.forEach((row) => {\n  test(row, () => {});\n});`,
      `rows.map((row) => test(row, () => {}));`,
      `rows['map']((row) => test(row, () => {}));`,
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

test('prefer-each follows the import of a test runner through a rename, a namespace, an alias, a member and a cast', () => {
  typescriptRuleTester().run('prefer-each', rule, {
    valid: [],
    invalid: [
      { setup: `import * as nt from 'node:test';`, declaration: 'nt.test' },
      { setup: `import * as nt from 'node:test';`, declaration: 'nt.default' },
      { setup: `import nt from 'node:test';`, declaration: 'nt' },
      { setup: `import nt from 'node:test';`, declaration: 'nt.only' },
      { setup: `import nt from 'node:test';`, declaration: 'nt.describe' },
      {
        setup: `import { test as check } from 'node:test';`,
        declaration: 'check',
      },
      {
        setup: `import { test } from 'node:test'; const check = test;`,
        declaration: 'check',
      },
      {
        setup: `import { test } from 'node:test'; const check = win ? test.skip : test;`,
        declaration: 'check',
      },
      {
        setup: `import { test } from 'node:test';`,
        declaration: '(win ? test.skip : test)',
      },
      {
        setup: `import { test } from 'node:test';`,
        declaration: `test['only']`,
      },
      {
        setup: `import { test } from 'node:test'; const { skip } = test;`,
        declaration: 'skip',
      },
      {
        setup: `import { test } from 'node:test';`,
        declaration: '(test as any)',
      },
    ].map(({ setup, declaration }) => ({
      code: `${setup}\n${loopOver(declaration)}`,
      errors: [{ messageId: 'preferEach', line: 2 }],
    })),
  });
});

test('prefer-each passes a loop over a test() that is not of these runners', () => {
  typescriptRuleTester().run('prefer-each', rule, {
    valid: [
      `import { test } from 'claude-code/testing';\n${LOOP}`,
      `import { test } from './fixture.ts';\n${LOOP}`,
      `import { base as test } from 'vitest';\n${LOOP}`,
      // A namespace is not the test function, also when its name is test.
      `import * as test from 'node:test';\n${loopOver('test.only')}`,
      // No import declaration: the rule does not follow it.
      `import test = require('node:test');\n${LOOP}`,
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
      `for (const row of rows) {\n  test.expectFailure(row, () => {});\n}`,
      `const cases = rows.map((row) => ({ ...row, at: 0 }));`,
      `items.forEach((item) => {\n  process(item);\n});`,
      `for (const row of rows) {\n  object.test(row, () => {});\n}`,
      // The member that a variable names, not the member map.
      `rows[map]((row) => test(row, () => {}));`,
      // The second argument of forEach is its thisArg, not its callback.
      `rows.forEach(visit, () => { test('x', () => {}); });`,
    ].map((code) => NODE_TEST + code),
    invalid: [],
  });
});

test('prefer-each passes a loop inside a test case that is declared through a rename, a namespace, a modifier or any chain of test and it, and reports one inside a suite or a test() of another module', () => {
  typescriptRuleTester().run('prefer-each', rule, {
    valid: [
      `import { test as check } from 'node:test';\n${loopInside('check', 'check')}`,
      `import * as nt from 'node:test';\n${loopInside('nt.test', 'nt.test')}`,
      `import { test } from 'node:test';\n${loopInside('test.expectFailure', 'test')}`,
      `import * as nt from 'node:test';\n${loopInside('nt.only', 'nt.test')}`,
      `import * as nt from 'node:test';\n${loopInside('nt.skip', 'nt.test')}`,
      `import * as nt from 'node:test';\n${loopInside('nt.todo', 'nt.test')}`,
      `import * as nt from 'node:test';\n${loopInside('nt.expectFailure', 'nt.test')}`,
      `import { only as test, it } from 'node:test';\n${loopInside('test', 'it')}`,
      `import { test } from 'node:test';\n${loopInside('test.it', 'test')}`,
      `import { test } from 'node:test';\n${loopInside('test.test', 'test')}`,
      `import { test } from 'node:test';\n${loopInside('test.it.only', 'test')}`,
      `import { test } from 'node:test';\n${loopInside('test.it.expectFailure', 'test')}`,
      `import { test } from 'node:test';\n${loopInside('test.it.test', 'test')}`,
      `import { test } from 'node:test';\n${loopInside('test.it.it.only', 'test')}`,
      `import { test } from 'vitest';\n${loopInside('test.each(rows)', 'test')}`,
    ],
    invalid: [
      {
        code: `import * as nt from 'node:test';\n${loopInside('nt.describe', 'nt.test')}`,
        errors: [{ messageId: 'preferEach', line: 3 }],
      },
      {
        code: `import { test } from 'node:test';\n${loopInside('test.describe', 'test')}`,
        errors: [{ messageId: 'preferEach', line: 3 }],
      },
      {
        code: `import { it, test } from 'node:test';\n${loopInside('it.suite.only', 'test')}`,
        errors: [{ messageId: 'preferEach', line: 3 }],
      },
      {
        code: `import { it } from 'node:test'; import { test } from './fixture.ts';\n${loopInside('test', 'it')}`,
        errors: [{ messageId: 'preferEach', line: 3 }],
      },
    ],
  });
});
