import assert from 'node:assert/strict';

import { report } from '@zukhruf/errors';
import { test } from '@zukhruf/parameterized-test';

import * as own from './exit-error.ts';
import {
  ExitError,
  ProcessEndedError,
  ProgramNotExecutableError,
  ProgramNotFoundError,
  SpawnRefusedError,
  StartError,
  WorkingDirectoryError,
} from './index.ts';
import * as ownStart from './start-error.ts';
import { node } from './testing/node.ts';

/** `module` is a second evaluation of `original`, so it exports the same names. */
function assertCopy<T extends object>(
  module: unknown,
  original: T,
): asserts module is T {
  if (typeof module !== 'object' || module === null)
    throw new Error('the import gave no module');
  assert.deepEqual(Object.keys(module), Object.keys(original));
}

test('an ExitError names the process and the end and has the stderr', async () => {
  // Arrange
  const run = await node(
    "process.stderr.write('no such key'); process.exit(3);",
  ).run();

  // Act
  const error = new ExitError('vault', run);

  // Assert
  assert.deepEqual(
    { message: error.message, end: error.end, stderr: error.stderr },
    {
      message: 'vault ended (exit code 3): no such key',
      end: { exitCode: 3 },
      stderr: 'no such key',
    },
  );
});

test('an ExitError of a run that a signal ended names the signal', async () => {
  // Arrange
  const run = await node("process.kill(process.pid, 'SIGKILL');").run();

  // Act
  const error = new ExitError('worker', run);

  // Assert
  assert.deepEqual(
    { message: error.message, end: error.end },
    { message: 'worker ended (SIGKILL)', end: { signal: 'SIGKILL' } },
  );
});

test('an ExitError keeps the last 16 KiB of the stderr, as a ProcessEndedError does', async () => {
  // Arrange
  const run = await node(
    "process.stderr.write('a'.repeat(20 * 1024) + 'the end'); process.exitCode = 1;",
  ).run();

  // Act
  const error = new ExitError('tool', run);

  // Assert
  assert.deepEqual(
    { length: error.stderr.length, last: error.stderr.endsWith('the end') },
    { length: 16 * 1024, last: true },
  );
});

void test.each(
  [
    { wrote: 'x\n', message: 'tool ended (exit code 1): x' },
    { wrote: 'x\r\n', message: 'tool ended (exit code 1): x' },
    { wrote: 'x\n\n', message: 'tool ended (exit code 1): x\n' },
    { wrote: 'x \t\n', message: 'tool ended (exit code 1): x \t' },
    { wrote: 'a\r\nb\r\n', message: 'tool ended (exit code 1): a\r\nb' },
    { wrote: '\n', message: 'tool ended (exit code 1)' },
  ],
  ({ wrote, message }) =>
    test(`the message of an ExitError drops one final line end of the stderr ${JSON.stringify(wrote)}, and its stderr keeps it`, async () => {
      // Arrange
      const run = await node(
        `process.stderr.write(${JSON.stringify(wrote)}); process.exitCode = 1;`,
      ).run();

      // Act
      const error = new ExitError('tool', run);

      // Assert
      assert.deepEqual(
        { message: error.message, stderr: error.stderr },
        { message, stderr: wrote },
      );
    }),
);

test('an ExitError of a stderr longer than 16 KiB drops the final line end from its message, not from the 16 KiB that it keeps', async () => {
  // Arrange
  const run = await node(
    "process.stderr.write('a'.repeat(20 * 1024) + 'the end\\n'); process.exitCode = 1;",
  ).run();
  const tail = run.stderr.slice(-16 * 1024);

  // Act
  const error = new ExitError('tool', run);

  // Assert
  assert.deepEqual(
    { message: error.message, stderr: error.stderr },
    {
      message: `tool ended (exit code 1): ${tail.slice(0, -1)}`,
      stderr: tail,
    },
  );
});

test('an ExitError of a started process with only its end has no stderr in its message', async (t) => {
  // Arrange: the stderr goes to this program, so the end is all there is.
  const started = await node('process.exit(5);').start({
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'inherit',
    signal: t.signal,
  });
  const end = await started.ended;

  // Act
  const error = new ExitError('installer', end);

  // Assert
  assert.deepEqual(
    { message: error.message, end: error.end, stderr: error.stderr },
    {
      message: 'installer ended (exit code 5)',
      end: { exitCode: 5 },
      stderr: '',
    },
  );
});

test('report gives the message of an ExitError, with the stderr of the command, as a person can fix it', () => {
  // Arrange
  const error = new ExitError('vault', { exitCode: 3, stderr: 'no such key' });

  // Act
  const reported = report(error);

  // Assert
  assert.deepEqual(reported, {
    kind: 'operational',
    message: 'vault ended (exit code 3): no such key',
  });
});

void test.each(
  [
    new ProgramNotFoundError('vault', 'vault', 'install it', {
      cause: new Error('ENOENT'),
    }),
    new ProgramNotExecutableError('vault', '/bin/vault', 'open it', {
      cause: new Error('EACCES'),
    }),
  ],
  (error) =>
    test(`report gives the message of a ${error.name}, as a person can fix it`, () => {
      const reported = report(error);

      assert.deepEqual(reported, {
        kind: 'operational',
        message: error.message,
      });
    }),
);

void test.each(
  [
    new WorkingDirectoryError('vault', '/gone', 'it is gone', {
      cause: new Error('ENOENT'),
    }),
    new SpawnRefusedError('vault', new Error('spawn E2BIG')),
    new ProcessEndedError(
      'vault',
      { exitCode: 3 },
      'no such key',
      'it was ready',
    ),
  ],
  (error) =>
    test(`report finds a ${error.name} unexpected`, () => {
      const reported = report(error);

      assert.equal(reported.kind, 'unexpected');
    }),
);

test('report reads the mark of an ExitError that a second copy of the package throws', async () => {
  // Arrange: a module that Node loads again under another URL has classes of its own.
  const copy: unknown = await import(
    new URL('./exit-error.ts?copy', import.meta.url).href
  );
  assertCopy(copy, own);
  const error = new copy.ExitError('vault', { exitCode: 3 });

  // Act
  const reported = report(error);

  // Assert
  assert.notEqual(copy.ExitError, ExitError);
  assert.ok(error instanceof ExitError);
  assert.deepEqual(reported, {
    kind: 'operational',
    message: 'vault ended (exit code 3)',
  });
});

void test.each(
  [
    {
      leaf: ProgramNotFoundError,
      make: (copy: typeof ownStart) =>
        new copy.ProgramNotFoundError('git', 'git', 'git is gone', {
          cause: new Error('ENOENT'),
        }),
    },
    {
      leaf: ProgramNotExecutableError,
      make: (copy: typeof ownStart) =>
        new copy.ProgramNotExecutableError('git', '/bin/git', 'it is closed', {
          cause: new Error('EACCES'),
        }),
    },
    {
      leaf: WorkingDirectoryError,
      make: (copy: typeof ownStart) =>
        new copy.WorkingDirectoryError('git', '/gone', 'it is gone', {
          cause: new Error('ENOENT'),
        }),
    },
    {
      leaf: SpawnRefusedError,
      make: (copy: typeof ownStart) =>
        new copy.SpawnRefusedError('git', new Error('spawn E2BIG')),
    },
  ],
  ({ leaf, make }) =>
    test(`a ${leaf.name} of this module and of a second copy is a StartError and a ${leaf.name}, and no other leaf`, async () => {
      // Arrange: a module that Node loads again under another URL has classes of its own.
      const copy: unknown = await import(
        new URL('./start-error.ts?copy', import.meta.url).href
      );
      assertCopy(copy, ownStart);

      // Act
      const errors = [make(ownStart), make(copy)];

      // Assert
      assert.notEqual(copy.StartError, StartError);
      assert.deepEqual(
        errors.map((error) => [
          error instanceof StartError,
          [
            ProgramNotFoundError,
            ProgramNotExecutableError,
            WorkingDirectoryError,
            SpawnRefusedError,
          ].filter((one) => error instanceof one),
        ]),
        [
          [true, [leaf]],
          [true, [leaf]],
        ],
      );
    }),
);
