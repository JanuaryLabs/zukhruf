import { test } from 'node:test';

import { errorsWorkspace } from '../testing/errors-package.ts';
import { typedRuleTester } from '../testing/rule-tester.ts';
import rule from './no-error-message-parameter.ts';

test('a leaf whose constructor hands a parameter to super() as the message is reported', async () => {
  // Arrange
  const code = [
    `import { ErrorScope } from '@zukhruf/errors';`,
    `const errors = new ErrorScope('@x/pool');`,
    `export class DisposedError extends Error {`,
    `  static { errors.brand(this, 'DisposedError'); }`,
    `  constructor(message: string) {`,
    `    super(message);`,
    `  }`,
    `}`,
    `export class NoKeyError extends Error {`,
    `  static { errors.brandOperational(this, 'NoKeyError'); }`,
    `  constructor(reason: string | undefined, options: ErrorOptions) {`,
    `    super(reason!, options);`,
    `  }`,
    `}`,
    `export class StagesError extends AggregateError {`,
    `  static { errors.brand(this, 'StagesError'); }`,
    `  constructor(failures: Error[], text: string) {`,
    `    super(failures, text);`,
    `  }`,
    `}`,
    `abstract class PoolError extends Error {`,
    `  static { errors.brandFamily(this, 'PoolError'); }`,
    `  constructor(readonly pool: string, message: string) {`,
    `    super(message);`,
    `  }`,
    `}`,
    `export class ClosedError extends PoolError {`,
    `  static { errors.brand(this, 'ClosedError'); }`,
    `  constructor(pool: string, sentence: string) {`,
    `    super(pool, sentence);`,
    `  }`,
    `}`,
    `export class LostError extends Error {`,
    `  static { errors.brand(this, 'LostError'); }`,
    `  constructor(...args: [string, ErrorOptions]) {`,
    `    super(...args);`,
    `  }`,
    `}`,
    ``,
  ].join('\n');
  await using fixture = await errorsWorkspace('.', { 'src/errors.ts': code });
  const handed = (parameter: string, line: number) => ({
    messageId: 'messageParameter',
    data: { parameter },
    line,
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('no-error-message-parameter', rule, {
    valid: [],
    invalid: [
      {
        filename: fixture.path('src/errors.ts'),
        code,
        errors: [
          handed('message', 6),
          handed('reason', 12),
          handed('text', 18),
          handed('sentence', 30),
          handed('args', 36),
        ],
      },
    ],
  });
});

test('a leaf that writes its own sentence passes, and so do a family and a class with no brand', async () => {
  // Arrange
  const code = [
    `import { ErrorScope } from '@zukhruf/errors';`,
    `const errors = new ErrorScope('@x/pool');`,
    `export class JobLostError extends Error {`,
    `  static { errors.brand(this, 'JobLostError'); }`,
    `  constructor(readonly job: string, options?: ErrorOptions) {`,
    '    super(`The job ${job} is lost. Send it again.`, options);',
    `  }`,
    `}`,
    `export class DisposedError extends Error {`,
    `  static { errors.brand(this, 'DisposedError'); }`,
    `  constructor() {`,
    `    const sentence = 'The pool is disposed. Make a new one.';`,
    `    super(sentence);`,
    `  }`,
    `}`,
    `export class StagesError extends AggregateError {`,
    `  static { errors.brand(this, 'StagesError'); }`,
    `  constructor(failures: Error[]) {`,
    '    super(failures, `${String(failures.length)} stages failed.`);',
    `  }`,
    `}`,
    `abstract class PathError extends Error {`,
    `  static { errors.brandFamily(this, 'PathError'); }`,
    `  constructor(message: string, readonly path: string) {`,
    `    super(message);`,
    `  }`,
    `}`,
    `export class NoFileError extends PathError {`,
    `  static { errors.brand(this, 'NoFileError'); }`,
    `  constructor(path: string) {`,
    '    super(`No file is at ${path}.`, path);',
    `  }`,
    `}`,
    `abstract class KeyError extends Error {`,
    `  static { errors.brandFamily(this, 'KeyError'); }`,
    `  constructor(key: string) {`,
    '    super(`The key ${key} is refused.`);',
    `  }`,
    `}`,
    `export class ExpiredKeyError extends KeyError {`,
    `  static { errors.brand(this, 'ExpiredKeyError'); }`,
    `  constructor(key: string) {`,
    `    super(key);`,
    `  }`,
    `}`,
    `export class Unsent extends Error {`,
    `  constructor(message: string) {`,
    `    super(message);`,
    `  }`,
    `}`,
    ``,
  ].join('\n');
  await using fixture = await errorsWorkspace('.', { 'src/errors.ts': code });

  // Act + Assert
  typedRuleTester(fixture.root).run('no-error-message-parameter', rule, {
    valid: [{ filename: fixture.path('src/errors.ts'), code }],
    invalid: [],
  });
});
