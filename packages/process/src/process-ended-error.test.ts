import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { ProcessEndedError } from './index.ts';
import { node } from './testing/node.ts';

const ENDED = `${process.execPath} ended (exit code 1) before it was ready`;

void test.each(
  [
    { wrote: 'x\n', message: `${ENDED}: x` },
    { wrote: 'x\r\n', message: `${ENDED}: x` },
    { wrote: 'x\n\n', message: `${ENDED}: x\n` },
    { wrote: 'x \t\n', message: `${ENDED}: x \t` },
    { wrote: 'a\r\nb\r\n', message: `${ENDED}: a\r\nb` },
    { wrote: '\n', message: ENDED },
  ],
  ({ wrote, message }) =>
    test(`the message of a ProcessEndedError drops one final line end of the stderr ${JSON.stringify(wrote)}, and its stderr keeps it`, async () => {
      // Act
      const started = node(
        `process.stderr.write(${JSON.stringify(wrote)}); process.exitCode = 1;`,
      ).start({ ready: { line: 'never' } });

      // Assert
      await assert.rejects(started, (error) => {
        assert.ok(error instanceof ProcessEndedError);
        assert.deepEqual(
          { message: error.message, stderr: error.stderr },
          { message, stderr: wrote },
        );
        return true;
      });
    }),
);

test('a ProcessEndedError of a stderr longer than 16 KiB drops the final line end from its message, not from the 16 KiB that it keeps', async () => {
  // Arrange
  const tail = `${'a'.repeat(20 * 1024)}the end\n`.slice(-16 * 1024);

  // Act
  const started = node(
    "process.stderr.write('a'.repeat(20 * 1024) + 'the end\\n'); process.exitCode = 1;",
  ).start({ ready: { line: 'never' } });

  // Assert
  await assert.rejects(started, (error) => {
    assert.ok(error instanceof ProcessEndedError);
    assert.deepEqual(
      { message: error.message, stderr: error.stderr },
      { message: `${ENDED}: ${tail.slice(0, -1)}`, stderr: tail },
    );
    return true;
  });
});
