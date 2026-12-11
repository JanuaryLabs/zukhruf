import { type FileHandle, open } from 'node:fs/promises';
import { join } from 'node:path';

import { hashDirectory } from './directory-hash.ts';
import { isErrno } from './errno.ts';
import { FileNotFoundError } from './file-not-found-error.ts';
import type { FileSystem } from './file-system.ts';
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
      if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR'))
        throw new FileNotFoundError(name, this.root, { cause: error });
      throw error;
    }
  }

  /** `h1:` and the base64 of Go's `dirhash.Hash1` over every file under the root. */
  snapshot(): Promise<string> {
    return hashDirectory(this.root);
  }
}
