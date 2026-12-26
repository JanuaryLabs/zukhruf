import type { DirEntry, FileSystem } from './file-system.ts';

/**
 * Every entry below the folder, each with its path, as Go's `fs.WalkDir`:
 * hidden names too, a folder before what it holds, and each folder's entries in
 * the byte order of their names. It goes into no symbolic link that it finds;
 * the folder that you give can be one, as in Go. Each path starts at the root
 * of the file system, not at `folder`, so `open` takes it. An error of
 * `readDir`, such as `FileNotFoundError` for a folder that is not there,
 * rejects as it is and ends the walk.
 */
export async function* walkDir(
  fileSystem: FileSystem,
  folder: string,
): AsyncGenerator<readonly [path: string, entry: DirEntry]> {
  for (const entry of await fileSystem.readDir(folder)) {
    const path = folder === '.' ? entry.name : `${folder}/${entry.name}`;
    yield [path, entry];
    if (entry.isDirectory) yield* walkDir(fileSystem, path);
  }
}
