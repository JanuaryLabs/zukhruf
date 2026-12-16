import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import { isErrno } from './errno.ts';

/**
 * Puts the entries of the directory `path` on the disk: a file created,
 * renamed, linked or removed in it stays after a power loss.
 *
 * On Windows it does nothing: its sync needs a handle that may write, and Node
 * opens a directory only for reading (ADR 0016). A file system that refuses to
 * sync a directory (`EINVAL`, `ENOTSUP`) leaves the change as durable as it
 * makes it. A path that is not a directory rejects with `ENOTDIR`.
 */
export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  await using handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY,
  );
  try {
    await handle.sync();
  } catch (error) {
    if (!isErrno(error, 'EINVAL') && !isErrno(error, 'ENOTSUP')) throw error;
  }
}
