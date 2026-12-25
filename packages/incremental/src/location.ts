import { lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { isMissingFileError } from '@zukhruf/fs';

import { type DiskName, folderOfPath, realPath } from './disk-names.ts';

/** Where a path leads on the disk, with each symbolic link resolved. */
export type Location = {
  /** The entry in its real folder: what a deletion of the path removes. */
  readonly entry: string;
  /**
   * The real folder of what the entry leads to: its own, unless the entry is a
   * link to something.
   */
  readonly targetFolder: string;
};

/**
 * The location of a path, or undefined when nothing is there. It is
 * `not-utf8` when one of the two folders has such a name: no path of this
 * package can name a file there.
 */
export async function locate(
  path: string,
): Promise<Location | 'not-utf8' | undefined> {
  try {
    const folder = await realPath(dirname(path));
    if (folder.kind === 'not-utf8') {
      await lstat(path);
      return 'not-utf8';
    }
    const entry = join(folder.text, basename(path));
    const targetFolder = await realTargetFolder(entry, folder);
    return targetFolder.kind === 'not-utf8'
      ? 'not-utf8'
      : { entry, targetFolder: targetFolder.text };
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

async function realTargetFolder(
  entry: string,
  folder: DiskName,
): Promise<DiskName> {
  try {
    return folderOfPath(await realPath(entry));
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
    // A link that leads to nothing is there, and only this finds it.
    await lstat(entry);
    return folder;
  }
}
