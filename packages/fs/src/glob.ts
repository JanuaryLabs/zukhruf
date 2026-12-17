import { posix } from 'node:path';

import { FileNotFoundError } from './file-not-found-error.ts';
import type { DirEntry, FileSystem } from './file-system.ts';

// A part with one of these characters can mean more than its own text to
// minimatch, the matcher of Node's path.matchesGlob; a part without them is
// the name of a folder.
const magic = /[*?[\]{}()!+@\\]/;

async function list(
  fileSystem: FileSystem,
  folder: string,
): Promise<readonly DirEntry[]> {
  try {
    return await fileSystem.readDir(folder);
  } catch (error) {
    if (error instanceof FileNotFoundError) return [];
    throw error;
  }
}

/**
 * The paths under `folder` that the rest of the pattern can reach: one level
 * for a part of one folder, every level below for `**` or a part with a brace,
 * whose alternatives can hold a `/`.
 */
async function walk(
  fileSystem: FileSystem,
  folder: string,
  parts: readonly string[],
): Promise<string[]> {
  const [part = '', ...rest] = parts;
  const deep = part === '**' || part.includes('{');
  const entries = await list(fileSystem, folder);
  const found = await Promise.all(
    entries.map(async ({ name, isDirectory }) => {
      const path = folder === '.' ? name : `${folder}/${name}`;
      if (deep)
        return isDirectory
          ? [path, ...(await walk(fileSystem, path, parts))]
          : [path];
      if (!posix.matchesGlob(name, part)) return [];
      if (rest.length === 0) return [path];
      return isDirectory ? walk(fileSystem, path, rest) : [];
    }),
  );
  return found.flat();
}

/**
 * The paths of the file system that `path.posix.matchesGlob` of Node matches
 * with the pattern: `*` and `?` stay in one folder, `**` crosses folders,
 * `[!a]` and `{a,b}` as minimatch reads them, and a name that starts with `.`
 * matches only a pattern that starts with `.` there. It lists through
 * `readDir` only the folders that the pattern can reach, and follows no
 * symbolic link. The paths come depth first: each folder's entries in the
 * byte order of their names, a folder before what it holds. A folder that the
 * file system does not have gives no path; every other error rejects.
 */
export async function glob(
  fileSystem: FileSystem,
  pattern: string,
): Promise<string[]> {
  // Throws the TypeError of a pattern too long for minimatch, before any read.
  posix.matchesGlob('', pattern);
  const parts = pattern.split('/');
  const literal = parts.slice(0, -1).findIndex((part) => magic.test(part));
  const start = literal === -1 ? parts.length - 1 : literal;
  const root = start === 0 ? '.' : parts.slice(0, start).join('/');
  const paths = await walk(fileSystem, root, parts.slice(start));
  return paths.filter((path) => posix.matchesGlob(path, pattern));
}
