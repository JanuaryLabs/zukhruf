import assert from 'node:assert/strict';
import { once } from 'node:events';

/** The next line that a process writes. */
export async function nextLine(lines: AsyncIterator<string>): Promise<string> {
  const next = await lines.next();
  assert.ok(!next.done, 'the process ended with no line');
  return next.value;
}

/** Waits until the test has only `count` containers. */
export async function left(
  { containers }: { containers: () => Promise<unknown[]> },
  count: number,
  signal: AbortSignal,
) {
  while ((await containers()).length > count) signal.throwIfAborted();
  assert.equal((await containers()).length, count);
}

/** Waits until only the objects `names` are left of the kinds that have no process. */
export async function objectsLeft(
  { objects }: { objects: () => Promise<unknown[]> },
  names: readonly string[],
  signal: AbortSignal,
) {
  while ((await objects()).length > names.length) signal.throwIfAborted();
  assert.deepEqual(await objects(), names);
}

export async function aborted(signal: AbortSignal, limit: AbortSignal) {
  if (!signal.aborted) await once(signal, 'abort', { signal: limit });
}
