import { lstat, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { isErrno, isMissingFileError } from '@zukhruf/fs';

import { type DiskName, folderOfPath, realPath } from './disk-names.ts';
import { isHeld } from './held-files.ts';

/**
 * Whether an error says that a path cannot be followed to its end. These are
 * the errors of path_resolution(7), so they say something about the path, and
 * any other one about the disk. It is for a call that only looks a path up:
 * `open` gives `EACCES` for the mode of the file too.
 */
export function isUnresolvable(error: unknown): boolean {
  return (
    isMissingFileError(error) ||
    ['ELOOP', 'ENAMETOOLONG', 'EACCES'].some((code) => isErrno(error, code))
  );
}

/** What a path leads to: `nothing` also when it cannot be followed. */
export async function kindAt(
  path: string,
): Promise<'file' | 'other' | 'nothing'> {
  try {
    return (await stat(path)).isFile() ? 'file' : 'other';
  } catch (error) {
    if (isUnresolvable(error)) return 'nothing';
    throw error;
  }
}

/** Where a path leads on the disk, with each symbolic link resolved. */
export type Location = {
  /** The entry in its real folder: what a deletion of the path removes. */
  readonly entry: string;
  /**
   * The real folder of what the entry leads to, or what it leads to when that is
   * no file: its own folder, unless the entry is a link to something.
   */
  readonly targetFolder: string;
};

/**
 * What is at a recorded path, or at the held name of its file. Each removal
 * policy, and a run that keeps the record of a former output, asks only this.
 *
 * It is undefined when no file is there: nothing, or a folder, a pipe or
 * another kind. At a held name each kind counts, since no record says what a
 * person put there. It is `unreachable` when something is or may be there that
 * this package cannot compare with a use or a record: a folder of the path may
 * not be entered, or one of the two folders has a name that is not UTF-8.
 */
export async function locate(
  path: string,
): Promise<Location | 'unreachable' | undefined> {
  try {
    const kind = await kindAt(path);
    if (kind === 'other' && !(await lstat(path)).isSymbolicLink())
      return isHeld(basename(path)) ? 'unreachable' : undefined;
    const folder = await realPath(dirname(path));
    if (folder.kind === 'not-utf8') {
      await lstat(path);
      return 'unreachable';
    }
    const entry = join(folder.text, basename(path));
    const targetFolder = await realTargetFolder(entry, folder, kind);
    return targetFolder?.kind === 'text'
      ? { entry, targetFolder: targetFolder.text }
      : 'unreachable';
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    if (isUnresolvable(error)) return 'unreachable';
    throw error;
  }
}

// Undefined when the entry leads to something whose real path the system cannot
// give, such as one longer than PATH_MAX that a chain of links reaches.
async function realTargetFolder(
  entry: string,
  folder: DiskName,
  kind: 'file' | 'other' | 'nothing',
): Promise<DiskName | undefined> {
  try {
    const target = await realPath(entry);
    return kind === 'other' ? target : folderOfPath(target);
  } catch (error) {
    if (!isUnresolvable(error)) throw error;
    // A link that leads to nothing is there, and only this finds it.
    await lstat(entry);
    return (await kindAt(entry)) === 'nothing' ? folder : undefined;
  }
}
