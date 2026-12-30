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

test('a parameter that is one branch of a condition is reported at that branch', async () => {
  // Arrange
  const leaf = (parameters: string, message: string) =>
    [
      `import { ErrorScope } from '@zukhruf/errors';`,
      `const errors = new ErrorScope('@x/pool');`,
      `export class LostError extends Error {`,
      `  static { errors.brand(this, 'LostError'); }`,
      `  constructor(${parameters}) {`,
      `    super(${message});`,
      `  }`,
      `}`,
      ``,
    ].join('\n');
  const message = 'message: string';
  const optional = 'message?: string';
  const both = 'job: string | undefined, message: string';
  const cases: [parameters: string, argument: string, reported?: string][] = [
    [both, 'job === undefined ? message : `The job ${job} is lost.`'],
    [both, "job === undefined ? 'A job is lost.' : message"],
    [optional, "message ?? 'A job is lost.'"],
    [message, "message || 'A job is lost.'"],
    [both, "job === undefined ? '' : job && message"],
    [both, "((job ? (message) : 'A job is lost.'))"],
    [both, "job ? `The job ${job} is lost.` : (message || 'A job is lost.')"],
    [optional, "(message as string | undefined) ?? 'A job is lost.'"],
    [optional, "(message ? message! : 'A job is lost.') satisfies string"],
    ['first?: string, second?: string', 'first ?? second', 'first'],
    [
      'lost: boolean, ...args: [string, ErrorOptions]',
      "...(lost ? args : ['A job is lost.'])",
      'args',
    ],
  ];
  await using fixture = await errorsWorkspace('.', {
    'src/errors.ts': leaf(message, 'message'),
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('no-error-message-parameter', rule, {
    valid: [],
    invalid: cases.map(([parameters, argument, reported = 'message']) => ({
      filename: fixture.path('src/errors.ts'),
      code: leaf(parameters, argument),
      errors: [
        {
          messageId: 'messageParameter' as const,
          data: { parameter: reported },
          line: 6,
        },
      ],
    })),
  });
});

test('a condition whose branches each write a sentence passes', async () => {
  // Arrange
  const leaf = (parameters: string, message: string) =>
    [
      `import { ErrorScope } from '@zukhruf/errors';`,
      `const errors = new ErrorScope('@x/pool');`,
      `export class LostError extends Error {`,
      `  static { errors.brandOperational(this, 'LostError'); }`,
      `  constructor(${parameters}) {`,
      `    super(${message});`,
      `  }`,
      `}`,
      ``,
    ].join('\n');
  const optional = 'job: string | undefined';
  const cases: [parameters: string, argument: string][] = [
    ["kind: 'a' | 'b'", "kind === 'a' ? 'One.' : 'Two.'"],
    [
      optional,
      "job === undefined ? 'A job is lost.' : `The job ${job} is lost.`",
    ],
    [optional, "job ? `The job ${job} is lost.` : 'A job is lost.'"],
    [optional, "`The job ${job ?? 'with no name'} is lost.`"],
    [optional, "`The job${job ? ` ${job}` : ''} is lost.`"],
    [optional, "'A job is lost' + (job ? `: ${job}` : '.')"],
    ['job: string', 'job && `The job ${job} is lost.`'],
    [
      'jobs: string[]',
      "jobs.length > 1 ? `${jobs.join()} are lost.` : 'A job is lost.'",
    ],
  ];
  await using fixture = await errorsWorkspace('.', {
    'src/errors.ts': leaf('job: string', '`The job ${job} is lost.`'),
  });

  // Act + Assert
  typedRuleTester(fixture.root).run('no-error-message-parameter', rule, {
    valid: cases.map(([parameters, argument]) => ({
      filename: fixture.path('src/errors.ts'),
      code: leaf(parameters, argument),
    })),
    invalid: [],
  });
});
