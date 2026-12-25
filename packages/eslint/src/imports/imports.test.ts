import assert from 'node:assert/strict';

import { Linter } from 'eslint';
import nodeTest from 'eslint-node-test';
import tseslint from 'typescript-eslint';

import { test } from '@zukhruf/parameterized-test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import noOtherTestRunner from './no-other-test-runner.ts';
import noPlaywrightTest from './no-playwright-runner.ts';
import noRawDatabaseSync from './no-raw-database-sync.ts';
import noStateManagers from './no-state-managers.ts';
import noTestFileImport from './no-test-file-import.ts';

test('no-state-managers bans each package and its subpaths in every import form', () => {
  typescriptRuleTester().run('no-state-managers', noStateManagers, {
    valid: [
      { code: `import { useQuery } from '@tanstack/react-query';` },
      // A package whose name merely starts with a banned one.
      { code: `import x from 'zustand-adjacent';` },
    ],
    invalid: [
      { code: `import { create } from 'zustand';` },
      { code: `import { persist } from 'zustand/middleware';` },
      { code: `import type { Store } from 'redux';` },
      { code: `export { atom } from 'jotai';` },
      { code: `export * from 'mobx';` },
      { code: `const toolkit = await import('@reduxjs/toolkit');` },
    ].map((item) => ({ ...item, errors: [{ messageId: 'banned' }] })),
  });
});

test('no-playwright-test', () => {
  typescriptRuleTester().run('no-playwright-test', noPlaywrightTest, {
    valid: [
      { code: `import { test } from 'node:test';` },
      { code: `import { chromium } from 'playwright';` },
    ],
    invalid: [
      {
        code: `import { test } from '@playwright/test';`,
        errors: [{ messageId: 'banned' }],
      },
    ],
  });
});

test('no-other-test-runner bans each runner but node:test and Vitest', () => {
  typescriptRuleTester().run('no-other-test-runner', noOtherTestRunner, {
    valid: [
      { code: `import { test } from 'node:test';` },
      { code: `import { expect, test } from 'vitest';` },
      // The jest-dom matchers that a Vite app's Vitest setup registers.
      { code: `import '@testing-library/jest-dom/vitest';` },
    ],
    invalid: [
      { code: `import { expect, jest } from '@jest/globals';` },
      { code: `import { run } from 'jest';` },
      { code: `import type { Config } from 'jest/config';` },
      { code: `import { describe } from 'mocha';` },
      { code: `import 'jasmine';` },
      { code: `import test from 'ava';` },
      { code: `import t from 'tap';` },
      { code: `import test from 'tape';` },
      { code: `import { test } from 'uvu';` },
    ].map((item) => ({ ...item, errors: [{ messageId: 'banned' }] })),
  });
});

test('no-test-file-import reports every import form of a .test. or .spec. file', () => {
  typescriptRuleTester().run('no-test-file-import', noTestFileImport, {
    valid: [
      { code: `import { arrange } from './helpers.ts';` },
      { code: `import { test } from 'node:test';` },
      { code: `import { cases } from './testing/store-cases.ts';` },
      // A name that only contains the word.
      { code: `import { latest } from './latest.test-data.ts';` },
      { code: `import snapshot from './api.test.ts.snap';` },
      { code: `const key = './a.test.ts';` },
      // The name makes a test file, not the folder, and not test- or -test.
      { code: `import { stack } from './test/stack.ts';` },
      { code: `import { stack } from '../test/testing/stack.ts';` },
      { code: `import { rows } from './test-rows.ts';` },
      { code: `import { step } from './fix-test.ts';` },
      { code: `import { step } from './fix_test.ts';` },
      { code: `import { test } from './test.ts';` },
      // The query or the fragment names a test file, and the path does not.
      { code: `import { stack } from './stack.ts?from=a.test.ts';` },
      { code: `import { stack } from './stack.ts#a.test.ts';` },
      { code: `import { stack } from './a?b/c.test.ts';` },
      { code: `import { stack } from 'pkg?x=a.test.ts';` },
      { code: `import { stack } from '?from=a.test.ts';` },
      { code: `import { stack } from '#app/stack.ts#a.test.ts';` },
      { code: 'const stack = await import(`./${name}?x=/a.test.ts`);' },
      { code: 'const stack = await import(`${path}#a.test.ts`);' },
      // The configs select a test file by its name in lower case.
      { code: `import { server } from './API.TEST.ts';` },
      // require() loads its first argument.
      { code: `const module = require(name, './a.test.ts');` },
      { code: 'const stack = await import(`./test/stack.ts`);' },
      { code: 'const path = `./a.test.ts`;' },
      { code: 'const snapshot = await import(`./a.test.ts${ending}`);' },
      { code: `const module = await import(find('./a.test.ts'));` },
      { code: `const address = resolve('./a.test.ts');` },
    ],
    invalid: [
      { code: `import { server } from './api.test.ts';` },
      { code: `import './setup.spec.js';` },
      { code: `import type { Case } from '../cases.test.mts';` },
      { code: `export { server } from './api.spec.tsx';` },
      { code: `export * from './api.test.cjs';` },
      { code: `const module = await import('./api.test.ts');` },
      { code: `const module = require('./api.test.cts');` },
      { code: 'const module = require(`./api.test.cts`);' },
      { code: `import { server } from '#app/api.test.ts';` },
      { code: 'const module = await import(`./api.test.ts`);' },
      { code: 'const module = await import(`./${name}.test.ts`);' },
      // A cast changes no value.
      { code: `const module = await import('./api.test.ts' as string);` },
      { code: 'const module = await import(`./api.test.ts` as string);' },
      {
        code: `const module = await import('./api.test.ts' satisfies string);`,
      },
      { code: `const module = await import('./api.test.ts'!);` },
      {
        code: `const module = await import('./a.test.ts' as unknown as string);`,
      },
      // A variable part of the query leaves the path as it is.
      { code: 'const module = await import(`./api.test.ts?run=${run}`);' },
      { code: 'const module = require(`./api.test.cts#${run}`);' },
    ].map((item) => ({ ...item, errors: [{ messageId: 'matched' }] })),
  });
});

/** The rules of the two that report `code` in a file that uses node:test. */
function reportingRules(code: string): Set<string | null> {
  const findings = new Linter().verify(
    `import { test } from 'node:test';\n${code}`,
    {
      files: ['**/*.ts'],
      languageOptions: { parser: tseslint.parser },
      plugins: {
        zukhruf: { rules: { 'no-test-file-import': noTestFileImport } },
        'node-test': nodeTest,
      },
      rules: {
        'zukhruf/no-test-file-import': 'error',
        'node-test/no-import-test-files': 'error',
      },
    },
    { filename: 'src/a.test.ts' },
  );
  return new Set(findings.map(({ ruleId }) => ruleId));
}

// Node runs the file for each of these. Vite gives its text or its address for
// some with raw or url.
void test.each(
  [
    '?',
    '#',
    '?again',
    '#again',
    '?raw',
    '?url',
    '?x&raw',
    '?raw&x',
    '?worker&url',
    '?raw=1',
    '?raw#x',
    '?x#raw',
    '?x#y&raw',
    '#raw',
    '#url',
    '#?raw',
    '#&url',
    '#x?raw',
    '#x&url',
    '?from=b.test.ts',
    '#/b.ts',
  ],
  (ending) =>
    test(`no-test-file-import reports ./b.test.ts${ending}, as no-import-test-files does`, () => {
      assert.deepEqual(
        reportingRules(`import './b.test.ts${ending}';`),
        new Set([
          'node-test/no-import-test-files',
          'zukhruf/no-test-file-import',
        ]),
      );
    }),
);

// The classes of imports that no rule of the presets reports, because
// no-import-test-files is off (docs/adr/0034 lists them). The other classes of
// that list are valid cases of the first test of this rule: a query that names
// a test file, a name in upper case, and a later argument of require().
void test.each(
  [
    { label: 'a file in a folder named test', code: `import '../test/b.ts';` },
    { label: 'a file named test', code: `import './test.ts';` },
    { label: 'a name that starts with test-', code: `import './test-b.ts';` },
    { label: 'a name that ends in -test', code: `import './b-test.ts';` },
    { label: 'a name that ends in _test', code: `import './b_test.ts';` },
    { label: 'a percent-encoded name', code: `import './b%2etest.ts';` },
    { label: 'a path that goes on', code: `import './b.test.ts/';` },
    {
      label: 'a type argument on the string',
      code: `await import('./b.test.ts'<string>);`,
    },
  ],
  ({ label, code }) =>
    test(`only no-import-test-files reports ${label}`, () => {
      assert.deepEqual(
        reportingRules(code),
        new Set(['node-test/no-import-test-files']),
      );
    }),
);

test('no-raw-database-sync bans new DatabaseSync of node:sqlite under each binding', () => {
  typescriptRuleTester().run('no-raw-database-sync', noRawDatabaseSync, {
    valid: [
      {
        code: `import { open } from '@zukhruf/sqlite-open';\nopen(path, { readOnly: true });`,
      },
      // A type names the class, and constructs nothing.
      {
        code: `import type { DatabaseSync } from 'node:sqlite';\nfunction read(database: DatabaseSync) {}`,
      },
      {
        code: `import { type DatabaseSync } from 'node:sqlite';\nfunction read(database: DatabaseSync) {}`,
      },
      // The same name that does not come from node:sqlite.
      { code: `class DatabaseSync {}\nnew DatabaseSync();` },
      {
        code: `import { DatabaseSync } from 'other-sqlite';\nnew DatabaseSync(path);`,
      },
    ],
    invalid: [
      {
        code: `import { DatabaseSync } from 'node:sqlite';\nnew DatabaseSync(':memory:');`,
      },
      {
        code: `import { DatabaseSync as NodeDatabase } from 'node:sqlite';\nnew NodeDatabase(path);`,
      },
      {
        code: `import * as sqlite from 'node:sqlite';\nnew sqlite.DatabaseSync(path);`,
      },
      {
        code: `import sqlite from 'node:sqlite';\nnew sqlite.DatabaseSync(path);`,
      },
      {
        code: `import * as sqlite from 'node:sqlite';\nnew sqlite['DatabaseSync'](path);`,
      },
      {
        code: `const { DatabaseSync } = require('node:sqlite');\nnew DatabaseSync(path);`,
      },
      {
        code: `const { DatabaseSync: Database } = require('node:sqlite');\nnew Database(path);`,
      },
      {
        code: `const sqlite = require('node:sqlite');\nnew sqlite.DatabaseSync(path);`,
      },
      { code: `new (require('node:sqlite').DatabaseSync)(path);` },
      {
        code: `const { DatabaseSync } = await import('node:sqlite');\nnew DatabaseSync(path);`,
      },
    ].map((item) => ({ ...item, errors: [{ messageId: 'matched' }] })),
  });
});
