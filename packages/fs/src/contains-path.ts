import { isAbsolute, relative, sep } from 'node:path';

/**
 * Whether `path` is `folder` or lies below it. The names are compared one at a
 * time and nothing is read from the disk, so a symbolic link is not followed:
 * give real paths when a link must not lead out of the folder. A relative path
 * starts at the working directory, as in `path.relative`.
 */
export function containsPath(folder: string, path: string): boolean {
  const way = relative(folder, path);
  // Windows gives an absolute path when the two are on different drives.
  return !isAbsolute(way) && way.split(sep)[0] !== '..';
}
