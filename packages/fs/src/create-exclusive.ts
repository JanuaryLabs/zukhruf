import { link, lstat, unlink, writeFile } from 'node:fs/promises';

import type { Clock } from '@zukhruf/async';

import { CreateExclusiveWarning } from './create-exclusive-warning.ts';
import { draftOf } from './draft.ts';
import { isErrno, isMissingFileError } from './errno.ts';
import { patiently } from './patiently.ts';

/**
 * Creates `path` holding `content` unless it already exists. Linking a fully
 * written file makes creation atomic, so the file is never seen empty. When
 * the create fails and the removal of its draft fails too, it rejects with a
 * `SuppressedError`: its `suppressed` is the failure of the create, and its
 * `error` is the failure of the removal.
 */
export async function createExclusive(
  path: string,
  content: string,
  { clock }: { clock: Clock },
) {
  const draft = draftOf(path);
  const created = await createFromDraft(draft, path, content, clock);
  // A draft left behind has a unique name, so it never blocks a key; failing to remove it must not change whether `path` was created, so nobody is left to tell of it.
  await removeDraft(draft, clock).catch((error: unknown) => {
    process.emitWarning(new CreateExclusiveWarning(error, { draft }));
  });
  return created;
}

async function createFromDraft(
  draft: string,
  path: string,
  content: string,
  clock: Clock,
) {
  try {
    await writeFile(draft, content);
    await patiently(() => link(draft, path), { clock });
    return true;
  } catch (error) {
    if (isErrno(error, 'EEXIST')) return false;
    await using removing = new AsyncDisposableStack();
    removing.defer(() => removeDraft(draft, clock));
    throw error;
  }
}

async function removeDraft(draft: string, clock: Clock) {
  try {
    await patiently(() => unlink(draft), { clock });
  } catch (error) {
    if (!saysNoDraft(error) && (await mayBeThere(draft))) throw error;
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

// A write that failed before it opened the draft left none, and a path that
// cannot name a file (a name too long or with a null byte, a parent that is a
// file, a loop of symbolic links) never held one.
function saysNoDraft(error: unknown): boolean {
  return (
    isMissingFileError(error) ||
    isErrno(error, 'ENAMETOOLONG') ||
    isErrno(error, 'ELOOP') ||
    isErrno(error, 'ERR_INVALID_ARG_VALUE')
  );
}
