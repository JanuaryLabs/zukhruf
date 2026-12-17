import type { Dirent } from 'node:fs';
import { type FileHandle, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { hashDirectory } from './directory-hash.ts';
import { isErrno } from './errno.ts';
import { FileNotFoundError } from './file-not-found-error.ts';
import {
  type DirEntry,
  type FileSystem,
  assertValidFolderName,
  byName,
} from './file-system.ts';
import { assertValidName } from './valid-name.ts';

/** A folder on the disk as a file system, as Go's `os.DirFS`. */
export class DirFileSystem implements FileSystem {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async open(name: string): Promise<FileHandle> {
    assertValidName(name);
    try {
      return await open(join(this.root, name), 'r');
    } catch (error) {
      throw this.#missing(name, error);
    }
  }

  /** Reads the folder each time: a folder on the disk changes. A symbolic link is no directory, as Go reports it. */
  async readDir(name: string): Promise<readonly DirEntry[]> {
    assertValidFolderName(name);
    let entries: Dirent[];
    try {
      entries = await readdir(join(this.root, name), { withFileTypes: true });
    } catch (error) {
      throw this.#missing(name, error);
    }
    return entries
      .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
      .sort(byName);
  }

  /** `h1:` and the base64 of Go's `dirhash.Hash1` over every file under the root. */
  snapshot(): Promise<string> {
    return hashDirectory(this.root);
  }

  #missing(name: string, error: unknown): unknown {
    return isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')
      ? new FileNotFoundError(name, this.root, { cause: error })
      : error;
  }
}
