/** The file system has no file at the name that `open` was given, or no folder at the name that `readDir` was given. */
export class FileNotFoundError extends Error {
  /** The name that `open` or `readDir` was given. */
  readonly path: string;
  /** The root of the file system. */
  readonly root: string;

  /** `cause` is the error underneath: Node's `ENOENT` or `ENOTDIR`, or the `Error` of `@huggingface/hub`. */
  constructor(path: string, root: string, options: { cause: unknown }) {
    super(`${root} has no file ${JSON.stringify(path)}`, options);
    this.name = 'FileNotFoundError';
    this.path = path;
    this.root = root;
  }
}
