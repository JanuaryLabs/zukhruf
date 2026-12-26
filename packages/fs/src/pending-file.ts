import { lstat, unlink } from 'node:fs/promises';

import type { Clock } from '@zukhruf/async';

import { draftOf } from './draft.ts';
import { isErrno, isMissingFileError } from './errno.ts';
import { patiently } from './patiently.ts';
import { PendingFileWarning } from './pending-file-warning.ts';
import { replaceFile } from './replace-file.ts';

/**
 * A file that replaces `path` once it is whole. The caller writes `draft`, by
 * any tool and of any size, and readers see the old file until `replace` moves
 * the draft over it. Go's `renameio` has the same type.
 *
 * It does not survive a power loss: the replacement can reach the disk before
 * the content does. `durableWrite` survives it. After a crash of the process
 * the draft stays beside `path`.
 */
export class PendingFile implements AsyncDisposable {
  /** The path of the draft, beside `path`, which the caller writes. */
  readonly draft: string;
  readonly #path: string;
  readonly #clock: Clock;

  /** `clock` runs the waits of `replace` and of the disposal while Windows refuses the file for a moment: `globalThis` in production. */
  constructor(path: string, { clock }: { readonly clock: Clock }) {
    this.draft = draftOf(path);
    this.#path = path;
    this.#clock = clock;
  }

  /** Moves the draft over `path` in one step. It rejects with the error of the rename: `ENOENT` when no draft is there. */
  async replace(): Promise<void> {
    await replaceFile(this.draft, this.#path, this.#clock);
  }

  /** Removes a draft that no `replace` moved. It never rejects: a draft that it cannot remove stays, and the process gets a `PendingFileWarning`. */
  async [Symbol.asyncDispose](): Promise<void> {
    // The name of the draft is this file's alone, so after a `replace` nothing
    // is there to remove. An error here would take the place of the error of
    // the write, as a SuppressedError.
    try {
      await patiently(() => unlink(this.draft), { clock: this.#clock });
    } catch (error) {
      if (!saysNoDraft(error) && (await mayBeThere(this.draft)))
        process.emitWarning(
          new PendingFileWarning(error, { draft: this.draft }),
        );
    }
  }
}

// A read-only file system refuses a removal before it looks for the draft.
async function mayBeThere(draft: string): Promise<boolean> {
  try {
    await lstat(draft);
    return true;
  } catch (error) {
    return !saysNoDraft(error);
  }
}

// A path that cannot name a file (a name too long or with a null byte, a parent
// that is a file, a loop of symbolic links) never held a draft.
function saysNoDraft(error: unknown): boolean {
  return (
    isMissingFileError(error) ||
    isErrno(error, 'ENAMETOOLONG') ||
    isErrno(error, 'ELOOP') ||
    isErrno(error, 'ERR_INVALID_ARG_VALUE')
  );
}
