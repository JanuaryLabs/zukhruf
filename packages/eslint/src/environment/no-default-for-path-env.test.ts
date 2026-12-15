import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Linter } from 'eslint';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-default-for-path-env.ts';

const ruleTester = typescriptRuleTester();

const settings = { zukhruf: { pathEnvKeys: ['DATA_DIR'] } };
const errors = [{ messageId: 'noDefault' }];

test('no-default-for-path-env', () => {
  ruleTester.run('no-default-for-path-env', rule, {
    valid: [
      // Only the startup `const env = z.object(...)` schema is checked.
      {
        code: `const body = z.object({ DATA_DIR: z.string().optional() });`,
        settings,
      },
      // A computed key resolves at runtime — not the literal pathEnvKey.
      {
        code: `const env = z.object({ [DATA_DIR]: z.string().default('x') });`,
        settings,
      },
      // A non-path key with a default is fine.
      {
        code: `const env = z.object({ PORT: z.string().default('3000'), DATA_DIR: z.string() });`,
        settings,
      },
    ],
    invalid: [
      {
        code: `const env = z.object({ DATA_DIR: z.string().default('/data') });`,
        settings,
        errors,
      },
      // .catch() is also a code-side fallback.
      {
        code: `const env = z.object({ DATA_DIR: z.string().catch('/data') });`,
        settings,
        errors,
      },
      // .nullable() lets the path be unset.
      {
        code: `const env = z.object({ DATA_DIR: z.string().nullable() });`,
        settings,
        errors,
      },
      // An aliased zod import (zod.object) must still be recognized.
      {
        code: `const env = zod.object({ DATA_DIR: zod.string().default('/data') });`,
        settings,
        errors,
      },
    ],
  });
});

test('no-default-for-path-env checks no key without settings.zukhruf.pathEnvKeys', () => {
  ruleTester.run('no-default-for-path-env', rule, {
    valid: [
      {
        code: `const env = z.object({ DATA_DIR: z.string().default('/data') });`,
      },
    ],
    invalid: [],
  });
});

test('a host config that gives no-default-for-path-env its keys as an option is refused: they are a setting', () => {
  // Arrange
  const config: Linter.Config = {
    plugins: { zukhruf: { rules: { 'no-default-for-path-env': rule } } },
    rules: {
      'zukhruf/no-default-for-path-env': [
        'error',
        { pathEnvKeys: ['DATA_DIR'] },
      ],
    },
  };

  // Act + Assert
  assert.throws(
    () => new Linter().verify('const env = z.object({});', config),
    /"zukhruf\/no-default-for-path-env":\s+Value \[\{"pathEnvKeys":\["DATA_DIR"\]\}\] should NOT have more than 0 items/,
  );
});
