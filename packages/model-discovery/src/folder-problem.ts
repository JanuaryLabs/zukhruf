import { constants } from 'node:os';

import { isErrno } from '@zukhruf/fs';
import { Client, FullDiskAccess } from '@zukhruf/tcc';

import type { DiscoveryProblem } from './finding.ts';

export type FolderProblem = Extract<
  DiscoveryProblem,
  { kind: 'folder-unreadable' | 'folder-protected' }
>;

/** The codes of a path that names no folder: it does not exist, or it went away. */
const absences = ['ENOENT', 'ENOTDIR'];

/** The codes of a folder that is there and refuses the read. */
const refusals = ['EACCES', 'EPERM'] as const;

/**
 * Whether the error is `EDEADLK`, which macOS gives for a dataless File
 * Provider item it does not download: libuv has no name for that errno, so it
 * is matched by number.
 */
function isDeadlock(error: unknown): boolean {
  return (
    Error.isError(error) &&
    'errno' in error &&
    error.errno === -constants.errno.EDEADLK
  );
}

/**
 * What a failed read of the folder `path` means: `undefined` for a folder
 * that is not there, else a problem. On macOS an `EPERM` is TCC or SIP, so it
 * is `folder-protected` with the remedy of `@zukhruf/tcc` for the client that
 * macOS charges this process to. Any other error propagates.
 */
export function folderProblem(
  error: unknown,
  discoverer: string,
  path: string,
): FolderProblem | undefined {
  if (absences.some((code) => isErrno(error, code))) return undefined;
  const code = isDeadlock(error)
    ? 'EDEADLK'
    : refusals.find((each) => isErrno(error, each));
  if (code === undefined) throw error;
  // The process that reads is the one that TCC judges, so its own platform decides.
  if (code === 'EPERM' && process.platform === 'darwin') {
    const remedy = new FullDiskAccess().remedy(
      Client.responsibleFor(process.pid),
    );
    return { kind: 'folder-protected', discoverer, path, remedy };
  }
  return { kind: 'folder-unreadable', discoverer, path, code };
}
