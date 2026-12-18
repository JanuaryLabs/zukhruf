import { test } from 'node:test';

import { errorsPackage, errorsTsconfig } from '../testing/errors-package.ts';
import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typedRuleTester } from '../testing/rule-tester.ts';
import rule from './no-foreign-error-scope.ts';

const imported = `import { ErrorScope } from '@zukhruf/errors';`;

async function workspace(files: Record<string, string> = {}) {
  return fixtureWorkspace({
    ...errorsPackage,
    'tsconfig.json': errorsTsconfig,
    'packages/pool/package.json': JSON.stringify({
      name: '@x/pool',
      type: 'module',
    }),
    // On disk, so the tsconfig holds the case.
    'packages/pool/src/errors.ts': 'export {};\n',
    ...files,
  });
}

test('a scope that names another package is reported, also through a renamed import', async () => {
  // Arrange
  await using fixture = await workspace();
  const filename = fixture.path('packages/pool/src/errors.ts');
  const otherPackage = [
    {
      messageId: 'otherPackage',
      data: { scope: '@x/queue', name: '@x/pool' },
    },
  ];

  // Act + Assert
  typedRuleTester(fixture.root).run('no-foreign-error-scope', rule, {
    valid: [],
    invalid: [
      {
        filename,
        code: `${imported} const errors = new ErrorScope('@x/queue');`,
        errors: otherPackage,
      },
      {
        filename,
        code: `${imported} const errors = new ErrorScope(\`@x/queue\`);`,
        errors: otherPackage,
      },
      {
        filename,
        code: `import { ErrorScope as Scope } from '@zukhruf/errors'; const errors = new Scope('@x/queue');`,
        errors: otherPackage,
      },
    ],
  });
});

test('a scope whose package is not a string literal is reported', async () => {
  // Arrange
  await using fixture = await workspace();
  const filename = fixture.path('packages/pool/src/errors.ts');
  const notLiteral = [{ messageId: 'notLiteral', data: { name: '@x/pool' } }];

  // Act + Assert
  typedRuleTester(fixture.root).run('no-foreign-error-scope', rule, {
    valid: [],
    invalid: [
      {
        filename,
        code: `${imported} const name = '@x/pool'; const errors = new ErrorScope(name);`,
        errors: notLiteral,
      },
      {
        filename,
        code: `${imported} const scope = 'x'; const errors = new ErrorScope(\`@\${scope}/pool\`);`,
        errors: notLiteral,
      },
    ],
  });
});

test('a scope in a file that no named package.json holds is reported', async () => {
  // Arrange
  await using fixture = await workspace({
    'scripts/package.json': JSON.stringify({ type: 'module' }),
    'scripts/errors.ts': 'export {};\n',
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('no-foreign-error-scope', rule, {
    valid: [],
    invalid: [
      {
        filename: fixture.path('scripts/errors.ts'),
        code: `${imported} const errors = new ErrorScope('@x/pool');`,
        errors: [{ messageId: 'noPackage' }],
      },
    ],
  });
});

test('a scope that names its package passes, also under a package.json with no name, and a class of another package named ErrorScope is not checked', async () => {
  // Arrange
  await using fixture = await workspace({
    'packages/pool/src/esm/package.json': JSON.stringify({ type: 'module' }),
    'packages/pool/src/esm/errors.ts': 'export {};\n',
  });
  const filename = fixture.path('packages/pool/src/errors.ts');

  // Act + Assert
  typedRuleTester(fixture.root).run('no-foreign-error-scope', rule, {
    valid: [
      {
        filename,
        code: `${imported} const errors = new ErrorScope('@x/pool');`,
      },
      {
        filename,
        code: `${imported} const errors = new ErrorScope(\`@x/pool\`);`,
      },
      {
        filename: fixture.path('packages/pool/src/esm/errors.ts'),
        code: `${imported} const errors = new ErrorScope('@x/pool');`,
      },
      {
        filename,
        code: `class ErrorScope { constructor(readonly name: string) {} } const errors = new ErrorScope('@x/queue');`,
      },
    ],
    invalid: [],
  });
});
