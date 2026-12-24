import type { Dirent } from 'node:fs';
import { type FileHandle, open, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { hashDirectory } from './directory-hash.ts';
import { isErrno } from './errno.ts';
import { FileNotFoundError } from './file-not-found-error.ts';
import {
  type DirEntry,
  type FileSystem,
  assertValidFolderName,
  byName,
} from './file-system.ts';
import { invalidArgument } from './invalid-argument.ts';
import { assertValidName } from './valid-name.ts';

/** A folder on the disk as a file system, as Go's `os.DirFS`. */
export class DirFileSystem implements FileSystem {
  readonly root: string;

  /**
   * Throws a `TypeError` with the code `ERR_INVALID_ARG_VALUE` for an empty
   * `root`, which Go's `os.DirFS` refuses too: `join` would read it as the
   * working directory. The name of the working directory is `.`.
   */
  constructor(root: string) {
    if (root === '')
      throw invalidArgument(
        'The root of a DirFileSystem is "", which names no folder: give the path of a folder, or "." for the working directory',
      );
    this.root = root;
  }

  async open(name: string): Promise<FileHandle> {
    assertValidName(name);
    try {
      return await open(join(this.root, name), 'r');
    } catch (error) {
      throw this.#missing('file', name, error);
    }
  }

  /** Reads the folder each time: a folder on the disk changes. A symbolic link is no directory, as Go reports it. */
  async readDir(name: string): Promise<readonly DirEntry[]> {
    assertValidFolderName(name);
    let entries: Dirent[];
    try {
      entries = await readdir(join(this.root, name), { withFileTypes: true });
    } catch (error) {
      throw this.#missing('folder', name, error);
    }
    return entries
      .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
      .sort(byName);
  }

  /**
   * `h1:` and the base64 of Go's `dirhash.Hash1` over every file under the
   * root. Rejects with a `DOMException` named `NotReadableError`, with the
   * `path` of the file, when a file changes while the snapshot reads it.
   */
  async snapshot(): Promise<string> {
    try {
      return await hashDirectory(this.root);
    } catch (error) {
      // A folder can go while the hash lists it; Node lists with `scandir`.
      const kind =
        Reflect.get(Object(error), 'syscall') === 'scandir' ? 'folder' : 'file';
      throw this.#missing(kind, this.#nameOf(error), error);
    }
  }

  /** The name of the path in Node's error, and `.` for the root. */
  #nameOf(error: unknown): string {
    const path: unknown = Reflect.get(Object(error), 'path');
    if (typeof path !== 'string') return '.';
    return relative(this.root, path).split(sep).join('/') || '.';
  }

  #missing(kind: 'file' | 'folder', name: string, error: unknown): unknown {
    return isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')
      ? new FileNotFoundError(kind, name, this.root, { cause: error })
      : error;
  }
}
