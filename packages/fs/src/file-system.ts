import type { FileHandle } from 'node:fs/promises';

/** A tree of files that only reads, as Go's `io/fs.FS`. */
export interface FileSystem {
  /**
   * Opens the file for reading. The name is relative, with `/` between its
   * folders, and valid as Go's `fs.ValidPath` says. Rejects with
   * `FileNotFoundError` when the file system has no file at the name.
   */
  open(name: string): Promise<FileHandle>;
  /** Names the bytes of the whole file system: the same bytes give the same snapshot. */
  snapshot(): Promise<string>;
}
