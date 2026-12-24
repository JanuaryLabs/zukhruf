import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

import { isMissingFileError } from '@zukhruf/fs';

/** Where a path leads on the disk, with each symbolic link resolved. */
export type Location = {
  /** The entry in its real folder: what a deletion of the path removes. */
  readonly entry: string;
  /** What the entry leads to: itself, unless it is a link to something. */
  readonly target: string;
};

/** The location of a path, or undefined when nothing is there. */
export async function locate(path: string): Promise<Location | undefined> {
  try {
    const entry = await entryAt(path);
    return { entry, target: await resolveTarget(entry) };
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

/** The path in its real folder. Rejects with ENOENT when there is no folder. */
export async function entryAt(path: string): Promise<string> {
  return join(await realpath(dirname(path)), basename(path));
}

async function resolveTarget(entry: string): Promise<string> {
  try {
    return await realpath(entry);
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
    // A link that leads to nothing is there, and only this finds it.
    await lstat(entry);
    return entry;
  }
}

/** Whether the real path is the real folder or inside it. */
export function contains(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  // Windows gives an absolute path when the two are on different drives.
  return !isAbsolute(rest) && rest.split(sep)[0] !== '..';
}
