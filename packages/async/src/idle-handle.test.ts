import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Runs `body` in a process of its own, where `refs` is a RefCount on an IdleHandle, and gives what it wrote. */
async function run(body: string): Promise<string> {
  const program = `
    import { IdleHandle, RefCount } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const refs = new RefCount(new IdleHandle());
    ${body}`;
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--conditions=@zukhruf/source', '--input-type=module', '--eval', program],
    { timeout: 10_000 },
  );
  return stdout;
}

describe('IdleHandle', () => {
  test('a process whose only work holds it runs until the work ends, and then exits by itself', async () => {
    // Arrange: an unref'd timer keeps no process running, as the socket of such a work does not.
    const body = `
      const work = refs.hold();
      setTimeout(() => {
        console.log('the work ended');
        work[Symbol.dispose]();
      }, 200).unref();`;

    // Act
    const stdout = await run(body);

    // Assert
    assert.equal(stdout, 'the work ended\n');
  });

  test('a process whose work does not hold it exits before that work ends', async () => {
    // Arrange
    const body = `setTimeout(() => console.log('the work ended'), 200).unref();`;

    // Act
    const stdout = await run(body);

    // Assert
    assert.equal(stdout, '');
  });
});
