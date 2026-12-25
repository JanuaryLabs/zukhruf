import { errors } from './errors.ts';

// The file system gives 0 as the device or the inode, which means that it does
// not know the number. Two files could then not be told apart.
export class FileIdentityError extends Error {
  override readonly name = 'FileIdentityError';
  static {
    errors.brandOperational(this, 'FileIdentityError');
  }
  /** The file or folder. */
  readonly path: string;

  constructor(path: string) {
    super(
      `The file system gives no device or inode number for "${path}", so a prune cannot tell which files are in use: move it to a file system that gives them`,
    );
    this.path = path;
  }
}
