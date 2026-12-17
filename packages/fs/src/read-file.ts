import type { FileSystem } from './file-system.ts';

/**
 * The bytes of the whole file at the name, as Go's `fs.ReadFile`: it opens the
 * file with `open`, reads it to the end and closes it. Rejects as `open` does,
 * with `FileNotFoundError` when the file system has no file at the name.
 */
export function readFile(fileSystem: FileSystem, name: string): Promise<Buffer>;
/**
 * The text of the whole file at the name, decoded with the encoding, as
 * `readFile` of `node:fs/promises` decodes it.
 */
export function readFile(
  fileSystem: FileSystem,
  name: string,
  encoding: BufferEncoding,
): Promise<string>;
export async function readFile(
  fileSystem: FileSystem,
  name: string,
  encoding?: BufferEncoding,
): Promise<Buffer | string> {
  await using file = await fileSystem.open(name);
  return encoding === undefined
    ? await file.readFile()
    : await file.readFile(encoding);
}
