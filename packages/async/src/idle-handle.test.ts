import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, test } from 'node:test';

/** Runs `body` in a process of its own, where `refs` is a RefCount on an IdleHandle, and gives what it wrote. */
function run(body: string): string {
  const program = `
    import { IdleHandle, RefCount } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const refs = new RefCount(new IdleHandle());
    ${body}`;
  return execFileSync(
    process.execPath,
    ['--conditions=@zukhruf/source', '--input-type=module', '--eval', program],
    { encoding: 'utf8', timeout: 10_000 },
  );
}

describe('IdleHandle', () => {
  test('a process whose only work holds it runs until the work ends, and then exits by itself', () => {
    // Arrange: an unref'd timer keeps no process running, as the socket of such a work does not.
    const body = `
      const work = refs.hold();
      setTimeout(() => {
        console.log('the work ended');
        work[Symbol.dispose]();
      }, 200).unref();`;

    // Act
    const stdout = run(body);

    // Assert
    assert.equal(stdout, 'the work ended\n');
  });

  test('a process whose work does not hold it exits before that work ends', () => {
    // Arrange
    const body = `setTimeout(() => console.log('the work ended'), 200).unref();`;

    // Act
    const stdout = run(body);

    // Assert
    assert.equal(stdout, '');
  });
});
