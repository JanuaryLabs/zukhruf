import { test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-namespace-export.ts';

test('a module exported as a namespace is reported, of types only and of values, also under the name default', () => {
  typescriptRuleTester().run('no-namespace-export', rule, {
    valid: [],
    invalid: [
      `export type * as EngineApi from './engine-api.ts';`,
      `export * as engine from './engine-api.ts';`,
      `export * as default from './engine-api.ts';`,
    ].map((code) => ({
      code,
      filename: 'index.ts',
      errors: [{ messageId: 'namespaceExport' }],
    })),
  });
});

test('a namespace import that the file exports is reported at its export, also under another name and as the default', () => {
  typescriptRuleTester().run('no-namespace-export', rule, {
    valid: [],
    invalid: [
      `import * as api from './engine-api.ts';\nexport { api };`,
      `import * as api from './engine-api.ts';\nexport type { api };`,
      `import * as api from './engine-api.ts';\nexport { type api };`,
      `import type * as api from './engine-api.ts';\nexport { api };`,
      `import type * as api from './engine-api.ts';\nexport type { api };`,
      `import * as api from './engine-api.ts';\nexport { api as engine };`,
      `import * as api from './engine-api.ts';\nexport { api as default };`,
      `import * as api from './engine-api.ts';\nexport default api;`,
    ].map((code) => ({
      code,
      filename: 'index.ts',
      errors: [{ messageId: 'namespaceExport', line: 2 }],
    })),
  });
});

test('each export of one namespace import is reported, also when the import comes after it', () => {
  typescriptRuleTester().run('no-namespace-export', rule, {
    valid: [],
    invalid: [
      {
        code: `export { api, api as engine };\nimport * as api from './engine-api.ts';`,
        filename: 'index.ts',
        errors: [
          { messageId: 'namespaceExport', line: 1 },
          { messageId: 'namespaceExport', line: 1 },
        ],
      },
    ],
  });
});

test('an export that gives each type its own name passes, and so does a namespace import that the file only uses', () => {
  typescriptRuleTester().run('no-namespace-export', rule, {
    valid: [
      `export * from './engine-api.ts';`,
      `export type * from './engine-api.ts';`,
      `export type { Container } from './engine-api.ts';`,
      `import { api } from './engine-api.ts'; export { api };`,
      `import type * as api from './engine-api.ts'; export type Container = api.Container;`,
      `import * as api from './engine-api.ts'; api.start();`,
      `import * as api from './engine-api.ts'; export default api.start;`,
      `import * as api from './engine-api.ts'; export function run(api: string) { return api; }`,
    ].map((code) => ({ code, filename: 'index.ts' })),
    invalid: [],
  });
});

test('a re-export of a namespace that another file made passes in this file, because only the other file tells what the name is', () => {
  typescriptRuleTester().run('no-namespace-export', rule, {
    valid: [
      { code: `export { api } from './namespaces.ts';`, filename: 'index.ts' },
    ],
    invalid: [
      {
        code: `export * as api from './engine-api.ts';`,
        filename: 'namespaces.ts',
        errors: [{ messageId: 'namespaceExport' }],
      },
    ],
  });
});
