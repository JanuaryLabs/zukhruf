import { constants } from 'node:os';

import { isErrno } from '@zukhruf/fs';
import { Client, FullDiskAccess } from '@zukhruf/tcc';

import type { DiscoveryProblem } from './finding.ts';

/** A folder or a file that refused its read. */
export type ReadProblem = Extract<
  DiscoveryProblem,
  { kind: 'folder-unreadable' | 'file-unreadable' | 'folder-protected' }
>;

/** The codes of a path that names no folder: it does not exist, or it went away. */
const absences = ['ENOENT', 'ENOTDIR'];

/** The codes of a folder that is there and refuses the read. */
const refusals = ['EACCES', 'EPERM'] as const;

/** Why a folder that is there refused its read. */
export type Refusal = Extract<
  DiscoveryProblem,
  { kind: 'folder-unreadable' }
>['code'];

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
 * What a failed read of a folder means: `absent` for a folder that is not
 * there, else the code of its refusal. Any other error propagates.
 */
export function folderRefusal(error: unknown): Refusal | 'absent' {
  if (absences.some((code) => isErrno(error, code))) return 'absent';
  const code = isDeadlock(error)
    ? 'EDEADLK'
    : refusals.find((each) => isErrno(error, each));
  if (code === undefined) throw error;
  return code;
}

/**
 * The problem of the folder or file `path` that refused its read. On macOS an
 * `EPERM` is TCC or SIP, so it is `folder-protected` with the remedy of
 * `@zukhruf/tcc` for the client that macOS charges this process to, for a
 * file as for a folder.
 */
export function refusalProblem(
  code: Refusal,
  discoverer: string,
  path: string,
  entry: 'folder' | 'file',
): ReadProblem {
  // The process that reads is the one that TCC judges, so its own platform decides.
  if (code === 'EPERM' && process.platform === 'darwin') {
    const remedy = new FullDiskAccess().remedy(
      Client.responsibleFor(process.pid),
    );
    return { kind: 'folder-protected', discoverer, path, remedy };
  }
  return entry === 'folder'
    ? { kind: 'folder-unreadable', discoverer, path, code }
    : { kind: 'file-unreadable', discoverer, path, code };
}

/**
 * What a failed read of the folder `path` means: `undefined` for a folder
 * that is not there, else a problem. Any other error propagates.
 */
export function folderProblem(
  error: unknown,
  discoverer: string,
  path: string,
): ReadProblem | undefined {
  const refusal = folderRefusal(error);
  return refusal === 'absent'
    ? undefined
    : refusalProblem(refusal, discoverer, path, 'folder');
}
