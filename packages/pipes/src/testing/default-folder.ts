import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';

export interface DefaultFolder extends AsyncDisposable {
  /** A prefix that no other test uses. */
  readonly prefix: string;
  /** `/tmp/<prefix>-<uid>`, the folder that the package makes for the plain names of `prefix`. */
  readonly path: string;
}

/** The id of the user that runs the tests. */
export function currentUid(): number {
  if (process.getuid === undefined) throw new Error('Windows has no user ids');
  return process.getuid();
}

/** A fresh prefix, and the removal of its default folder at the end of the test. */
export function defaultFolder(): DefaultFolder {
  const prefix = `pipes-test-${randomUUID().slice(0, 8)}`;
  const path = `/tmp/${prefix}-${currentUid()}`;
  return {
    prefix,
    path,
    [Symbol.asyncDispose]: () => rm(path, { recursive: true, force: true }),
  };
}
