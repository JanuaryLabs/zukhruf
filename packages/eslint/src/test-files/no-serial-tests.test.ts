import { test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-serial-tests.ts';

const serial = [{ messageId: 'serial' }];

test('a concurrency option that is not true on a node:test declaration is reported', () => {
  typescriptRuleTester().run('no-serial-tests', rule, {
    valid: [],
    invalid: [
      ...['false', '0', '1', '4', 'availableParallelism()', 'limit'].map(
        (value) => ({
          code: `import { test } from 'node:test'; test('x', { concurrency: ${value} }, () => {});`,
          errors: serial,
        }),
      ),
      {
        code: `import { describe } from 'node:test'; const concurrency = 1; describe('s', { concurrency }, () => {});`,
        errors: serial,
      },
      {
        code: `import { suite } from 'node:test'; suite('s', { 'concurrency': false }, () => {});`,
        errors: serial,
      },
      {
        code: `import { it } from 'node:test'; it('x', { timeout: 1, concurrency: 2 }, () => {});`,
        errors: serial,
      },
    ],
  });
});

test('the declaration is found under another name, as a default or namespace import, and with only, skip or todo', () => {
  typescriptRuleTester().run('no-serial-tests', rule, {
    valid: [],
    invalid: [
      {
        code: `import { describe as group } from 'node:test'; group('s', { concurrency: false }, () => {});`,
        errors: serial,
      },
      {
        code: `import test from 'test'; test('x', { concurrency: false }, () => {});`,
        errors: serial,
      },
      {
        code: `import * as nt from 'node:test'; nt.describe('s', { concurrency: 1 }, () => {});`,
        errors: serial,
      },
      ...['only', 'skip', 'todo'].map((modifier) => ({
        code: `import { describe } from 'node:test'; describe.${modifier}('s', { concurrency: false }, () => {});`,
        errors: serial,
      })),
    ],
  });
});

test('a subtest t.test with a serial concurrency option is reported, from a callback parameter and from a TestContext parameter', () => {
  typescriptRuleTester().run('no-serial-tests', rule, {
    valid: [],
    invalid: [
      {
        code: `import { test } from 'node:test'; test('x', async (t) => { await t.test('y', { concurrency: 1 }, () => {}); });`,
        errors: serial,
      },
      {
        code: `import type { TestContext } from 'node:test'; async function cases(context: TestContext) { await context.test('y', { concurrency: false }, () => {}); }`,
        errors: serial,
      },
    ],
  });
});

test('the declarations of @zukhruf/parameterized-test, also inside each, are reported', () => {
  typescriptRuleTester().run('no-serial-tests', rule, {
    valid: [],
    invalid: [
      {
        code: `import { describe } from '@zukhruf/parameterized-test'; void describe.each([1], (n) => describe(String(n), { concurrency: false }, () => {}));`,
        errors: serial,
      },
      {
        code: `import { test } from '@zukhruf/parameterized-test'; test('x', { concurrency: 1 }, () => {});`,
        errors: serial,
      },
    ],
  });
});

test('options held in a const are read', () => {
  typescriptRuleTester().run('no-serial-tests', rule, {
    valid: [],
    invalid: [
      {
        code: `import { describe } from 'node:test'; const options = { concurrency: false }; describe('s', options, () => {});`,
        errors: serial,
      },
    ],
  });
});

test('concurrency true, other options, and a concurrency option outside a test declaration pass', () => {
  typescriptRuleTester().run('no-serial-tests', rule, {
    valid: [
      {
        code: `import { describe } from 'node:test'; describe('s', { concurrency: true }, () => {});`,
      },
      {
        code: `import { test } from 'node:test'; test('x', { timeout: 1000, skip: false }, () => {});`,
      },
      {
        code: `import { test } from 'node:test'; test('x', async () => { await pool.map(items, { concurrency: 1 }); });`,
      },
      {
        code: `function test(name, options) {} test('x', { concurrency: 1 });`,
      },
      {
        code: `import { test } from 'vitest'; test('x', { concurrency: 1 }, () => {});`,
      },
      {
        code: `import { test } from 'node:test'; items.map((t) => t.test('y', { concurrency: 1 }));`,
      },
    ],
    invalid: [],
  });
});
