/** The file system has no file at the name that `open` was given, no folder at the name that `readDir` was given, or no file or folder at a name that `snapshot` reads. */
export class FileNotFoundError extends Error {
  /** The name that `open` or `readDir` was given, or that `snapshot` read: `.` for the root. */
  readonly path: string;
  /** The root of the file system. */
  readonly root: string;

  /** `cause` is the error underneath, such as Node's `ENOENT` or `ENOTDIR`. */
  constructor(path: string, root: string, options: { cause: unknown }) {
    super(`${root} has no file ${JSON.stringify(path)}`, options);
    this.name = 'FileNotFoundError';
    this.path = path;
    this.root = root;
  }
}
