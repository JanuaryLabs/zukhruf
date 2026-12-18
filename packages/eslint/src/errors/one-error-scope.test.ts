import { test } from 'node:test';

import { errorsPackage, errorsTsconfig } from '../testing/errors-package.ts';
import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typedRuleTester } from '../testing/rule-tester.ts';
import rule from './one-error-scope.ts';

const pool = JSON.stringify({ name: '@x/pool', type: 'module' });
const scope = `import { ErrorScope } from '@zukhruf/errors';\nexport const errors = new ErrorScope('@x/pool');\n`;
const second = `import { ErrorScope } from '@zukhruf/errors';\nexport const more = new ErrorScope('@x/pool');\n`;

test('a second scope in another file of the package is reported, with the file and line of the first', async () => {
  // Arrange
  await using fixture = await fixtureWorkspace({
    ...errorsPackage,
    'tsconfig.json': errorsTsconfig,
    'packages/pool/package.json': pool,
    'packages/pool/src/errors.ts': scope,
    'packages/pool/src/more.ts': second,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('one-error-scope', rule, {
    valid: [],
    invalid: [
      {
        filename: fixture.path('packages/pool/src/more.ts'),
        code: second,
        errors: [
          {
            messageId: 'secondScope',
            data: { name: '@x/pool', file: 'src/errors.ts', line: 2 },
          },
        ],
      },
    ],
  });
});

test('of two scopes in one file, the second is reported', async () => {
  // Arrange
  const code = `${scope}export const more = new ErrorScope('@x/pool');\n`;
  await using fixture = await fixtureWorkspace({
    ...errorsPackage,
    'tsconfig.json': errorsTsconfig,
    'packages/pool/package.json': pool,
    'packages/pool/src/errors.ts': code,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('one-error-scope', rule, {
    valid: [],
    invalid: [
      {
        filename: fixture.path('packages/pool/src/errors.ts'),
        code,
        errors: [
          {
            messageId: 'secondScope',
            data: { name: '@x/pool', file: 'src/errors.ts', line: 2 },
            line: 3,
          },
        ],
      },
    ],
  });
});

test('the first scope of a package passes, and so does one scope in each of two packages', async () => {
  // Arrange
  await using fixture = await fixtureWorkspace({
    ...errorsPackage,
    'tsconfig.json': errorsTsconfig,
    'packages/pool/package.json': pool,
    'packages/pool/src/errors.ts': scope,
    'packages/pool/src/more.ts': second,
    'packages/queue/package.json': JSON.stringify({ name: '@x/queue' }),
    'packages/queue/src/errors.ts': `import { ErrorScope } from '@zukhruf/errors';\nexport const errors = new ErrorScope('@x/queue');\n`,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('one-error-scope', rule, {
    valid: [
      { filename: fixture.path('packages/pool/src/errors.ts'), code: scope },
      {
        filename: fixture.path('packages/queue/src/errors.ts'),
        code: `import { ErrorScope } from '@zukhruf/errors';\nexport const errors = new ErrorScope('@x/queue');\n`,
      },
    ],
    invalid: [],
  });
});

test('a scope in a test file or a test helper is not the package scope, and a class of another package named ErrorScope is no scope', async () => {
  // Arrange
  const lookalike = `class ErrorScope { constructor(readonly name: string) {} }\nexport const errors = new ErrorScope('@x/pool');\n`;
  await using fixture = await fixtureWorkspace({
    ...errorsPackage,
    'tsconfig.json': errorsTsconfig,
    'packages/pool/package.json': pool,
    // Each sorts before src/zeta.ts, so each would be the first scope.
    'packages/pool/src/a.test.ts': scope,
    'packages/pool/src/testing/a.ts': scope,
    'packages/pool/src/a.ts': lookalike,
    'packages/pool/src/zeta.ts': scope,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('one-error-scope', rule, {
    valid: [
      { filename: fixture.path('packages/pool/src/zeta.ts'), code: scope },
    ],
    invalid: [],
  });
});
