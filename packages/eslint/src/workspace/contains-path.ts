import { isAbsolute, relative, sep } from 'node:path';

/**
 * Whether `path` is `folder` or lies below it, by their names: nothing is read
 * from the disk. A copy of `containsPath` of `@zukhruf/fs`
 * (docs/copied-code.md).
 */
export function containsPath(folder: string, path: string): boolean {
  const way = relative(folder, path);
  // Windows gives an absolute path when the two are on different drives.
  return !isAbsolute(way) && way.split(sep)[0] !== '..';
}
