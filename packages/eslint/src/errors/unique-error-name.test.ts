import { test } from 'node:test';

import { errorsWorkspace } from '../testing/errors-package.ts';
import { typedRuleTester } from '../testing/rule-tester.ts';
import rule from './unique-error-name.ts';

const scope = `import { ErrorScope } from '@zukhruf/errors';\nexport const errors = new ErrorScope('@x/pool');\n`;

/** A module of `@x/pool` that brands a leaf named `name` with the scope of `./scope.ts`. */
function leaf(name: string): string {
  return [
    `import { errors } from './scope.ts';`,
    `export class ${name} extends Error {`,
    `  static {`,
    `    errors.brand(this, '${name}');`,
    `  }`,
    `}`,
    ``,
  ].join('\n');
}

test('a second leaf with one name in another file of the package is reported, with the file and line of the first', async () => {
  // Arrange
  await using fixture = await errorsWorkspace('packages/pool', {
    'packages/pool/src/scope.ts': scope,
    'packages/pool/src/disposed.ts': leaf('DisposedError'),
    'packages/pool/src/more.ts': leaf('DisposedError'),
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('unique-error-name', rule, {
    valid: [
      {
        filename: fixture.path('packages/pool/src/disposed.ts'),
        code: leaf('DisposedError'),
      },
    ],
    invalid: [
      {
        filename: fixture.path('packages/pool/src/more.ts'),
        code: leaf('DisposedError'),
        errors: [
          {
            messageId: 'repeatedName',
            data: {
              package: '@x/pool',
              name: 'DisposedError',
              file: 'src/disposed.ts',
              line: 4,
            },
            line: 4,
          },
        ],
      },
    ],
  });
});

test('a brandFamily of a name that a brand in the same file took is reported', async () => {
  // Arrange
  const code = [
    `import { ErrorScope } from '@zukhruf/errors';`,
    `const errors = new ErrorScope('@x/pool');`,
    `export class PoolError extends Error {`,
    `  static {`,
    `    errors.brand(this, 'PoolError');`,
    `  }`,
    `}`,
    `export abstract class PoolFamily extends Error {`,
    `  static {`,
    `    errors.brandFamily(this, 'PoolError');`,
    `  }`,
    `}`,
    ``,
  ].join('\n');
  await using fixture = await errorsWorkspace('packages/pool', {
    'packages/pool/src/errors.ts': code,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('unique-error-name', rule, {
    valid: [],
    invalid: [
      {
        filename: fixture.path('packages/pool/src/errors.ts'),
        code,
        errors: [
          {
            messageId: 'repeatedName',
            data: {
              package: '@x/pool',
              name: 'PoolError',
              file: 'src/errors.ts',
              line: 5,
            },
            line: 10,
          },
        ],
      },
    ],
  });
});

test('a brandOperational of a name that a brand in the same file took is reported', async () => {
  // Arrange
  const code = [
    `import { ErrorScope } from '@zukhruf/errors';`,
    `const errors = new ErrorScope('@x/pool');`,
    `export class KeyMissingError extends Error {`,
    `  static {`,
    `    errors.brand(this, 'KeyMissingError');`,
    `  }`,
    `}`,
    `export class OtherKeyMissingError extends Error {`,
    `  static {`,
    `    errors.brandOperational(this, 'KeyMissingError');`,
    `  }`,
    `}`,
    ``,
  ].join('\n');
  await using fixture = await errorsWorkspace('packages/pool', {
    'packages/pool/src/errors.ts': code,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('unique-error-name', rule, {
    valid: [],
    invalid: [
      {
        filename: fixture.path('packages/pool/src/errors.ts'),
        code,
        errors: [
          {
            messageId: 'repeatedName',
            data: {
              package: '@x/pool',
              name: 'KeyMissingError',
              file: 'src/errors.ts',
              line: 5,
            },
            line: 10,
          },
        ],
      },
    ],
  });
});

test('one name in each of two packages passes, and so does one brand of each name in a package', async () => {
  // Arrange
  const queue = [
    `import { ErrorScope } from '@zukhruf/errors';`,
    `const errors = new ErrorScope('@x/queue');`,
    `export class DisposedError extends Error {`,
    `  static {`,
    `    errors.brand(this, 'DisposedError');`,
    `  }`,
    `}`,
    ``,
  ].join('\n');
  await using fixture = await errorsWorkspace('packages/pool', {
    'packages/pool/src/scope.ts': scope,
    'packages/pool/src/disposed.ts': leaf('DisposedError'),
    'packages/pool/src/closed.ts': leaf('ClosedError'),
    'packages/queue/package.json': JSON.stringify({ name: '@x/queue' }),
    'packages/queue/src/errors.ts': queue,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('unique-error-name', rule, {
    valid: [
      {
        filename: fixture.path('packages/pool/src/disposed.ts'),
        code: leaf('DisposedError'),
      },
      {
        filename: fixture.path('packages/pool/src/closed.ts'),
        code: leaf('ClosedError'),
      },
      { filename: fixture.path('packages/queue/src/errors.ts'), code: queue },
    ],
    invalid: [],
  });
});

test('a brand in a test file or a test helper does not take a name, and a brand method of a class of another package named ErrorScope is no brand', async () => {
  // Arrange
  const lookalike = [
    `class ErrorScope { brand(_: unknown, __: string) {} }`,
    `export class DisposedError extends Error {`,
    `  static {`,
    `    new ErrorScope().brand(this, 'DisposedError');`,
    `  }`,
    `}`,
    ``,
  ].join('\n');
  await using fixture = await errorsWorkspace('packages/pool', {
    'packages/pool/src/scope.ts': scope,
    // Each sorts before src/zeta.ts, so each would take the name first.
    'packages/pool/src/a.test.ts': leaf('DisposedError'),
    'packages/pool/src/testing/a.ts': leaf('DisposedError').replace(
      './scope.ts',
      '../scope.ts',
    ),
    'packages/pool/src/a.ts': lookalike,
    'packages/pool/src/zeta.ts': leaf('DisposedError'),
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('unique-error-name', rule, {
    valid: [
      {
        filename: fixture.path('packages/pool/src/zeta.ts'),
        code: leaf('DisposedError'),
      },
    ],
    invalid: [],
  });
});
