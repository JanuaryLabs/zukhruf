import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Linter } from 'eslint';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-global-test-mock.ts';

test('no-global-test-mock reports the mock of node:test that belongs to no test', () => {
  typescriptRuleTester().run('no-global-test-mock', rule, {
    valid: [
      {
        code: `import { test } from 'node:test';\ntest('x', (t) => { t.mock.method(api, 'fetch'); });`,
      },
      {
        code: `import { type TestContext } from 'node:test';\nfunction refuse(t: TestContext) { t.mock.timers.enable(); }`,
      },
      // A mock of another library.
      { code: `import { mock } from 'bun:test';` },
      // A re-export reads no mock in this file.
      {
        code: `export { mock } from 'node:test';\nexport * from 'node:test';`,
      },
      // No import declaration: the rule does not follow it.
      {
        code: `import { it } from 'node:test';\nimport test = require('node:test');\ntest.mock.fn();`,
      },
      // Not node:test's test.
      { code: `const test = { mock: 1 };\nconsole.log(test.mock);` },
      {
        code: `import { it } from 'node:test';\nconst test = { mock: 1 };\nconsole.log(test.mock);`,
      },
      {
        code: `import { it } from 'node:test';\nit('x', (test) => { test.mock.fn(); });`,
      },
      {
        code: `import { describe } from 'node:test';\nimport { test } from './fixture.ts';\ntest.mock.fn();`,
      },
      {
        code: `import { describe } from 'node:test';\nimport { test } from 'vitest';\ntest.mock.fn();`,
      },
      { code: `import { describe } from 'node:test';\ntest.mock.fn();` },
      // A variable that is named mock, not the member mock.
      {
        code: `import { test } from 'node:test';\nfunction read(mock: string) { return test[mock]; }`,
      },
    ],
    invalid: [
      `import { describe, mock, test } from 'node:test';`,
      `import { mock } from 'test';`,
      `import { mock as nodeMock } from 'node:test';`,
      `import { test } from 'node:test';\ntest.mock.method(api, 'fetch');`,
      `import { it } from 'node:test';\nit.mock.fn();`,
      `import * as nt from 'node:test';\nnt.mock.fn();`,
      `import nt from 'node:test';\nnt.mock.fn();`,
      `import * as nt from 'node:test';\nnt.test.mock.fn();`,
      `import nt from 'node:test';\nnt.test.mock.fn();`,
      `import * as nt from 'node:test';\nnt['mock'].fn();`,
      `import * as nt from 'node:test';\nconst { mock } = nt;`,
      `import * as nt from 'node:test';\nconst { mock } = nt;\nmock.fn();`,
      `import * as nt from 'node:test';\nnt.default.mock.fn();`,
      `import { test as check } from 'node:test';\ncheck.mock.fn();`,
      `import { 'mock' as m } from 'node:test';\nm.fn();`,
      `import { test } from 'node:test';\nconst check = test;\ncheck.mock.fn();`,
      `import { test } from 'node:test';\ntest['mock'].fn();`,
      `import { test } from 'node:test';\nconst { mock } = test;`,
      `import { test } from 'node:test';\n(test as any).mock.fn();`,
      `import { test } from 'node:test';\ntest!.mock.fn();`,
      // One read, which both `test` and `it` lead to.
      `import { it, test } from 'node:test';\nconst check = slow ? test : it;\ncheck.mock.fn();`,
      `import { describe } from 'node:test';\nimport { test } from '@zukhruf/parameterized-test';\ntest.mock.fn();`,
      `import { test } from '@zukhruf/parameterized-test';\ntest.mock.fn();`,
      `import { it } from '@zukhruf/parameterized-test';\nit.mock.fn();`,
    ].map((code) => ({ code, errors: [{ messageId: 'matched' }] })),
  });
});

test('no-global-test-mock allows mock.module as a top-level statement, which lives as long as the test file process', () => {
  typescriptRuleTester().run('no-global-test-mock', rule, {
    valid: [
      // The subject builds its tool when it loads, so only a mock made before
      // the import reaches it; each test file runs in its own process.
      {
        code: `
          import { describe, it, mock } from 'node:test';
          mock.module('@ai-sdk/tool-web-fetch', {
            namedExports: { experimental_createWebFetchTool: (options) => create(options) },
          });
          const { rss } = await import('@deepagents/retrieval/connectors');
          describe('rss', () => { it('reads', () => {}); });
        `,
      },
      { code: `import * as nt from 'node:test';\nnt.mock.module('pg', {});` },
      {
        code: `import * as nt from 'node:test';\nconst { mock } = nt;\nmock.module('pg', {});`,
      },
    ],
    invalid: [
      `import { mock, test } from 'node:test';\ntest('x', () => { mock.module('pg', {}); });`,
      `import { describe, mock } from 'node:test';\ndescribe('x', () => { mock.module('pg', {}); });`,
      `import { mock } from 'node:test';\nfunction stubPg() { mock.module('pg', {}); }`,
      `import { mock } from 'node:test';\nmock.module('pg', {});\nmock.method(api, 'fetch');`,
      `import { mock } from 'node:test';\nmock.fn();`,
      `import { mock } from 'node:test';\nmock.timers.enable();`,
      `import { mock } from 'node:test';\nmock.property(api, 'url', 'x');`,
      `import { mock } from 'node:test';\nconst pg = mock.module('pg', {});`,
      `import { mock } from 'node:test';\nexport default mock.module('pg', {});`,
      `import { mock } from 'node:test';\nregister(mock.module);`,
      `import { mock } from 'node:test';\nmock[module]('pg', {});`,
      `import { test } from 'node:test';\ntest.mock.module('pg', {});`,
      `import { it } from 'node:test';\nit.mock.module('pg', {});`,
      // An assignment to a name that the file does not declare.
      `import * as nt from 'node:test';\n({ mock } = nt);\nmock.module('pg', {});`,
    ].map((code) => ({ code, errors: [{ messageId: 'matched' }] })),
  });
});

test('no-global-test-mock points at a real condition or an injected dependency, and keeps t.mock to an object the test made', () => {
  // Arrange
  const config: Linter.Config = {
    plugins: { tests: { rules: { 'no-global-test-mock': rule } } },
    rules: { 'tests/no-global-test-mock': 'error' },
  };

  // Act
  const [problem] = new Linter().verify(
    `import { mock } from 'node:test';\nmock.method(api, 'fetch');`,
    config,
  );

  // Assert
  const message = problem?.message ?? '';
  assert.match(
    message,
    /Make the condition real .*, or let the code take the dependency as an input\./,
  );
  assert.match(message, /t\.mock .* is for an object this test made itself\./);
  assert.doesNotMatch(message, /Use t\.mock/);
});
