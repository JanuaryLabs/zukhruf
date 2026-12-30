import { test } from 'node:test';

import { errorsWorkspace } from '../testing/errors-package.ts';
import { typedRuleTester } from '../testing/rule-tester.ts';
import rule from './require-error-brand.ts';

const scope = `import { ErrorScope } from '@zukhruf/errors';\n\nexport const errors = new ErrorScope('@x/pool');\n`;

const unbranded = `export class DisposedError extends Error {}\n`;

test('an error class with no brand is reported, with the call to add and the file and line of the scope', async () => {
  // Arrange
  const code = [
    `import { HttpError } from 'http-kit';`,
    `export class DisposedError extends Error {}`,
    `export class StagesError extends AggregateError {}`,
    `export class RangeRefusedError extends RangeError {`,
    `  static { console.log('loaded'); }`,
    `}`,
    `export abstract class PoolError extends Error {}`,
    `export class ClosedError extends PoolError {}`,
    `export class UnauthenticatedError extends HttpError<string> {}`,
    `export const LostError = class extends Error {};`,
    `export default class extends Error {}`,
    ``,
  ].join('\n');
  await using fixture = await errorsWorkspace('packages/pool', {
    'node_modules/http-kit/package.json': JSON.stringify({
      name: 'http-kit',
      types: './index.d.ts',
    }),
    'node_modules/http-kit/index.d.ts': `export declare class HttpError<Body> extends Error { body: Body; }\n`,
    'packages/pool/src/scope.ts': scope,
    'packages/pool/src/errors.ts': code,
  });
  const missing = (name: string, line: number, brand = 'brand') => ({
    messageId: 'missingBrand',
    data: {
      name,
      brand,
      scope: 'errors',
      package: '@x/pool',
      file: 'src/scope.ts',
      line: 3,
    },
    line,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('require-error-brand', rule, {
    valid: [],
    invalid: [
      {
        filename: fixture.path('packages/pool/src/errors.ts'),
        code,
        errors: [
          missing('DisposedError', 2),
          missing('StagesError', 3),
          missing('RangeRefusedError', 4),
          missing('PoolError', 7, 'brandFamily'),
          missing('ClosedError', 8),
          missing('UnauthenticatedError', 9),
          missing('LostError', 10),
          missing('<name>', 11),
        ],
      },
    ],
  });
});

test('a class with a brand of the scope passes whatever it extends, and so does a class that is no error', async () => {
  // Arrange
  const code = [
    `import { errors } from './scope.ts';`,
    `export abstract class PoolError extends Error {`,
    `  static { errors.brandFamily(this, 'PoolError'); }`,
    `}`,
    `export class ClosedError extends PoolError {`,
    `  static { errors.brand(this, 'ClosedError'); }`,
    `}`,
    `export class NoKeyError extends TypeError {`,
    `  static { errors.brandOperational(this, 'NoKeyError'); }`,
    `}`,
    `export class Jobs extends Map<string, string> {}`,
    `export class Job {}`,
    `export declare class ForeignError extends Error {}`,
    ``,
  ].join('\n');
  await using fixture = await errorsWorkspace('packages/pool', {
    'packages/pool/src/scope.ts': scope,
    'packages/pool/src/errors.ts': code,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('require-error-brand', rule, {
    valid: [{ filename: fixture.path('packages/pool/src/errors.ts'), code }],
    invalid: [],
  });
});

test('an ambient class passes, because it can have no static block', async () => {
  // Arrange
  const files = {
    'packages/pool/src/ambient-module.ts': `declare module 'x' { export class XError extends Error {} }\nexport {};\n`,
    'packages/pool/src/ambient-global.ts': `declare global { class GlobalError extends Error {} }\nexport {};\n`,
    'packages/pool/src/ambient-namespace.ts': `export declare namespace Outer { namespace Inner { class InnerError extends Error {} } }\n`,
    'packages/pool/src/module.d.ts': `declare module 'y' { export class YError extends Error {} }\n`,
    'packages/pool/src/exported.d.ts': `export class ExportedError extends Error {}\n`,
  };
  await using fixture = await errorsWorkspace('packages/pool', {
    'packages/pool/src/scope.ts': scope,
    ...files,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('require-error-brand', rule, {
    valid: Object.entries(files).map(([file, code]) => ({
      filename: fixture.path(file),
      code,
    })),
    invalid: [],
  });
});

test('a class that its static block brands by its own name passes, and one that brands another class is reported', async () => {
  // Arrange
  const code = [
    `import { errors } from './scope.ts';`,
    `export class ClosedError extends Error {`,
    `  static { errors.brand(ClosedError, 'ClosedError'); }`,
    `}`,
    `export const LostError = class Lost extends Error {`,
    `  static { errors.brand(Lost, 'LostError'); }`,
    `};`,
    `export class OtherError extends Error {`,
    `  static { errors.brand(ClosedError, 'OtherError'); }`,
    `}`,
    ``,
  ].join('\n');
  await using fixture = await errorsWorkspace('packages/pool', {
    'packages/pool/src/scope.ts': scope,
    'packages/pool/src/errors.ts': code,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('require-error-brand', rule, {
    valid: [],
    invalid: [
      {
        filename: fixture.path('packages/pool/src/errors.ts'),
        code,
        errors: [
          {
            messageId: 'missingBrand',
            data: {
              name: 'OtherError',
              brand: 'brand',
              scope: 'errors',
              package: '@x/pool',
              file: 'src/scope.ts',
              line: 3,
            },
            line: 8,
          },
        ],
      },
    ],
  });
});

test('a package whose shipped files construct no ErrorScope gets no report, and neither do the tests of one that does', async () => {
  // Arrange
  await using fixture = await errorsWorkspace('packages/pool', {
    'packages/pool/src/scope.ts': scope,
    'packages/pool/src/pool.test.ts': unbranded,
    'packages/pool/src/testing/pool.ts': unbranded,
    'packages/pool/src/pool.fixture.ts': unbranded,
    'packages/queue/package.json': JSON.stringify({ name: '@x/queue' }),
    'packages/queue/src/errors.ts': unbranded,
    // A scope that only a test constructs turns nothing on.
    'packages/queue/src/errors.test.ts': scope,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('require-error-brand', rule, {
    valid: [
      'packages/pool/src/pool.test.ts',
      'packages/pool/src/testing/pool.ts',
      'packages/pool/src/pool.fixture.ts',
      'packages/queue/src/errors.ts',
    ].map((file) => ({ filename: fixture.path(file), code: unbranded })),
    invalid: [],
  });
});
