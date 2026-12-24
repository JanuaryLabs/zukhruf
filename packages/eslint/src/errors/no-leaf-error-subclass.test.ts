import { test } from 'node:test';

import { errorsWorkspace } from '../testing/errors-package.ts';
import { typedRuleTester } from '../testing/rule-tester.ts';
import rule from './no-leaf-error-subclass.ts';

const scope = `import { ErrorScope } from '@zukhruf/errors'; const errors = new ErrorScope('@x/pool');`;
const leaf = `export class DisposedError extends Error { override readonly name = 'DisposedError'; static { errors.brand(this, 'DisposedError'); } }`;
const family = `export abstract class PoolError extends Error { abstract override readonly name: 'JobFailedError'; static { errors.brandFamily(this, 'PoolError'); } }`;

// On disk, so the tsconfig holds the case and the files it imports.
const caseFile = { 'src/case.ts': 'export {};\n' };

test('a subclass of a leaf in the same file is reported, as a class declaration and as a class expression', async () => {
  // Arrange
  await using fixture = await errorsWorkspace('.', caseFile);
  const filename = fixture.path('src/case.ts');
  const leafSubclass = [
    { messageId: 'leafSubclass', data: { leaf: 'DisposedError' } },
  ];

  // Act + Assert
  typedRuleTester(fixture.root).run('no-leaf-error-subclass', rule, {
    valid: [],
    invalid: [
      {
        filename,
        code: `${scope} ${leaf} export class ClosedError extends DisposedError {}`,
        errors: leafSubclass,
      },
      {
        filename,
        code: `${scope} ${leaf} export const ClosedError = class extends DisposedError {};`,
        errors: leafSubclass,
      },
      {
        filename,
        code: `${scope} const DisposedError = class extends Error { override readonly name = 'DisposedError'; static { errors.brand(this, 'DisposedError'); } }; export class ClosedError extends DisposedError {}`,
        errors: leafSubclass,
      },
    ],
  });
});

test('a subclass of a leaf that brandOperational brands is reported', async () => {
  // Arrange
  await using fixture = await errorsWorkspace('.', caseFile);

  // Act + Assert
  typedRuleTester(fixture.root).run('no-leaf-error-subclass', rule, {
    valid: [],
    invalid: [
      {
        filename: fixture.path('src/case.ts'),
        code: `${scope} export class KeyMissingError extends Error { override readonly name = 'KeyMissingError'; static { errors.brandOperational(this, 'KeyMissingError'); } } export class HostKeyMissingError extends KeyMissingError {}`,
        errors: [
          { messageId: 'leafSubclass', data: { leaf: 'KeyMissingError' } },
        ],
      },
    ],
  });
});

test('a subclass of a leaf that another file of the program declares is reported, by a named, a renamed and a namespace import', async () => {
  // Arrange
  await using fixture = await errorsWorkspace('.', {
    ...caseFile,
    'src/errors.ts': `${scope} ${leaf}\n`,
  });
  const filename = fixture.path('src/case.ts');

  // Act + Assert
  typedRuleTester(fixture.root).run('no-leaf-error-subclass', rule, {
    valid: [],
    invalid: [
      {
        filename,
        code: `import { DisposedError } from './errors.ts'; export class ClosedError extends DisposedError {}`,
        errors: [
          { messageId: 'leafSubclass', data: { leaf: 'DisposedError' } },
        ],
      },
      {
        filename,
        code: `import { DisposedError as Disposed } from './errors.ts'; export class ClosedError extends Disposed {}`,
        errors: [{ messageId: 'leafSubclass', data: { leaf: 'Disposed' } }],
      },
      {
        filename,
        code: `import * as pool from './errors.ts'; export class ClosedError extends pool.DisposedError {}`,
        errors: [
          { messageId: 'leafSubclass', data: { leaf: 'pool.DisposedError' } },
        ],
      },
    ],
  });
});

test('a subclass of a family, of Error, or of a class that a brand of another kind marks passes', async () => {
  // Arrange
  await using fixture = await errorsWorkspace('.', caseFile);
  const filename = fixture.path('src/case.ts');

  // Act + Assert
  typedRuleTester(fixture.root).run('no-leaf-error-subclass', rule, {
    valid: [
      {
        filename,
        code: `${scope} ${family} export class JobFailedError extends PoolError { override readonly name = 'JobFailedError'; static { errors.brand(this, 'JobFailedError'); } }`,
      },
      {
        filename,
        code: `${scope} ${leaf}`,
      },
      {
        filename,
        code: `class Registry { brand(target: unknown, name: string): void {} } const registry = new Registry(); class Marked extends Error { static { registry.brand(this, 'Marked'); } } export class Sub extends Marked {}`,
      },
      {
        filename,
        code: `${scope} class Other extends Error { override readonly name = 'Other'; } class Named extends Error { override readonly name = 'Named'; static { errors.brand(Other, 'Other'); } } export class Sub extends Named {}`,
      },
    ],
    invalid: [],
  });
});

test('a leaf that only a .d.ts declares is not checked: the declaration has no static block to read', async () => {
  // Arrange
  await using fixture = await errorsWorkspace('.', {
    ...caseFile,
    'node_modules/@x/queue/package.json': JSON.stringify({
      name: '@x/queue',
      type: 'module',
      exports: { '.': { types: './index.d.ts' } },
    }),
    'node_modules/@x/queue/index.d.ts': `export declare class DisposedError extends Error { readonly name = "DisposedError"; }\n`,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('no-leaf-error-subclass', rule, {
    valid: [
      {
        filename: fixture.path('src/case.ts'),
        code: `import { DisposedError } from '@x/queue'; export class ClosedError extends DisposedError {}`,
      },
    ],
    invalid: [],
  });
});
