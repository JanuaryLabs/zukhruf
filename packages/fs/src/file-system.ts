import type { FileHandle } from 'node:fs/promises';

import { assertValidName } from './valid-name.ts';

/** A tree of files that only reads, as Go's `io/fs.FS`. */
export interface FileSystem {
  /**
   * Opens the file for reading. The name is relative, with `/` between its
   * folders, and valid as Go's `fs.ValidPath` says. Rejects with
   * `FileNotFoundError` when the file system has no file at the name.
   */
  open(name: string): Promise<FileHandle>;
  /**
   * Lists the entries of the folder, sorted by the UTF-8 bytes of their
   * names, as Go's `fs.ReadDir`. The name is `.` for the root, or valid as
   * Go's `fs.ValidPath` says. Rejects with `FileNotFoundError` when the file
   * system has no folder at the name.
   */
  readDir(name: string): Promise<readonly DirEntry[]>;
  /**
   * Names the bytes of the whole file system: the same bytes give the same
   * snapshot. Rejects with `FileNotFoundError` of `.` when the root is no
   * folder, and of the name of a symbolic link under it that points at no file.
   */
  snapshot(): Promise<string>;
}

/** A file or a folder in a folder, as Go's `fs.DirEntry`. */
export type DirEntry =
  | { readonly name: string; readonly isDirectory: true }
  | {
      readonly name: string;
      readonly isDirectory: false;
      /** `other` is a named pipe, a socket or a device. */
      readonly type: 'file' | 'symlink' | 'other';
    };

/**
 * The name of a folder to list: `.` for the root, as Go's `fs.ValidPath`
 * takes it, or a valid name.
 */
export function assertValidFolderName(name: string): void {
  if (name !== '.') assertValidName(name);
}

/** The order of Go's `fs.ReadDir`: the UTF-8 bytes of the names. */
export function byName(a: DirEntry, b: DirEntry): number {
  return Buffer.compare(Buffer.from(a.name), Buffer.from(b.name));
}
