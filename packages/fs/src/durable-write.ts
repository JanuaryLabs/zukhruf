import { open } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { Clock } from '@zukhruf/async';

import { PendingFile } from './pending-file.ts';
import { syncDirectory } from './sync-directory.ts';

/**
 * Replaces `path` in one step like `atomicWrite`, and returns only once both
 * the new content and the replacement survive a power loss: a counter that
 * goes back after a crash would hand out a token twice.
 */
export async function durableWrite(
  path: string,
  content: string | Uint8Array,
  { clock, mode }: { clock: Clock; mode?: number },
) {
  await using pending = new PendingFile(path, { clock });
  // The rename keeps the draft's mode, so the draft gets `mode` before it.
  await writeSynced(pending.draft, content, mode);
  await pending.replace();
  // A rename lives in its directory, so the directory must reach the disk too.
  await syncDirectory(dirname(path));
}

async function writeSynced(
  path: string,
  content: string | Uint8Array,
  mode: number | undefined,
) {
  await using handle = await open(path, 'wx', mode);
  // The umask masks the mode of a new file; a chmod does not, as in write-file-atomic 5.0.1 (lib/index.js:134).
  if (mode !== undefined) await handle.chmod(mode);
  await handle.writeFile(content);
  await handle.sync();
}
