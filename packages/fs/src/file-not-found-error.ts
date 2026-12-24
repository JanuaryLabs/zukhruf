import { errors } from './errors.ts';

/** The file system has no file at the name that `open` was given, no folder at the name that `readDir` was given, or no file or folder at a name that `snapshot` reads. */
export class FileNotFoundError extends Error {
  override readonly name = 'FileNotFoundError';
  static {
    errors.brandOperational(this, 'FileNotFoundError');
  }
  /** The name that `open` or `readDir` was given, or that `snapshot` read: `.` for the root. */
  readonly path: string;
  /** The root of the file system. */
  readonly root: string;

  /**
   * `kind` is what the thrower looked for at `path`; `.` names the root, which
   * is a folder. `cause` is the error underneath, such as Node's `ENOENT` or
   * `ENOTDIR`.
   */
  constructor(
    kind: 'file' | 'folder',
    path: string,
    root: string,
    options: { cause: unknown },
  ) {
    super(
      path === '.'
        ? `There is no folder ${root}: make it, or correct the path`
        : `${root} has no ${kind} ${JSON.stringify(path)}: put it there, or correct the name`,
      options,
    );
    this.path = path;
    this.root = root;
  }
}
