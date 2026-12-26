import { readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import {
  DirFileSystem,
  FileNotFoundError,
  isErrno,
  walkDir,
} from '@zukhruf/fs';

/** The name as a disk that ignores case and Unicode forms compares it, such as the one of macOS. */
export function folded(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/**
 * The names in a folder of the disk as a read of a dataset lists them: hidden
 * ones too, and a symbolic link under its own name, with nothing from behind a
 * link to a folder.
 */
export class FolderListing {
  readonly #directory: string;
  /** Each folder, file, symbolic link and special file, such as a named pipe. */
  readonly names: ReadonlySet<string>;
  readonly #folders: ReadonlySet<string>;
  /** Each file, and each symbolic link but one that leads to no file. */
  readonly files: ReadonlySet<string>;
  readonly #links: ReadonlySet<string>;

  /** `listFolder` makes it. */
  constructor(
    directory: string,
    names: ReadonlySet<string>,
    folders: ReadonlySet<string>,
    files: ReadonlySet<string>,
    links: ReadonlySet<string>,
  ) {
    this.#directory = directory;
    this.names = names;
    this.#folders = folders;
    this.files = files;
    this.#links = links;
  }

  /**
   * Why the listing does not say what a write to the paths `written` does to
   * the file at `path`, or undefined when it does. It opens the path, since a
   * disk can find a file under a name that no listing gives.
   */
  async fault(
    path: string,
    written: ReadonlySet<string>,
  ): Promise<string | undefined> {
    const above = [...this.names].find(
      (name) => !this.#folders.has(name) && path.startsWith(`${name}/`),
    );
    if (above !== undefined)
      return `${path} lies below ${above}, which is a symbolic link, a file or a special file, such as a named pipe, and a read of a dataset looks behind none of them`;
    if (!this.files.has(path)) {
      if (this.#links.has(path))
        return `${path} is a symbolic link that leads to no file`;
      // A listed name is not opened: the open of a named pipe waits for a writer.
      return this.names.has(path) || (await this.#opens(path))
        ? `${path} is there, and the folder lists no file of that name: it is a folder or a special file, such as a named pipe, or it has the name in another case or Unicode form`
        : undefined;
    }
    if (!this.#links.has(path)) return undefined;
    const reached = await this.#reached(path);
    const target = [...written].find((name) => reached.has(folded(name)));
    return target === undefined
      ? undefined
      : `${path} is a symbolic link to ${target}, where this write puts rows`;
  }

  async #opens(path: string): Promise<boolean> {
    try {
      await using _file = await new DirFileSystem(this.#directory).open(path);
      return true;
    } catch (error) {
      if (error instanceof FileNotFoundError) return false;
      throw error;
    }
  }

  // Each name that the link leads through, up to the file, where the walk ends
  // with the EINVAL of a readlink of no link. A folder on the way that the
  // process may not read ends it too, with the error of the disk.
  async #reached(path: string): Promise<ReadonlySet<string>> {
    const root = await realpath(this.#directory);
    const reached = new Set<string>();
    let at = join(root, path);
    for (;;)
      try {
        const next = resolve(dirname(at), await readlink(at));
        at = join(await realpath(dirname(next)), basename(next));
        reached.add(folded(nameIn(root, at)));
      } catch (error) {
        if (isErrno(error, 'EINVAL')) return reached;
        throw error;
      }
  }
}

/** Lists the folder; one that is not there holds nothing. */
export async function listFolder(directory: string): Promise<FolderListing> {
  const names = new Set<string>();
  const folders = new Set<string>();
  const files = new Set<string>();
  const links = new Set<string>();
  const fileSystem = new DirFileSystem(directory);
  try {
    for await (const [name, entry] of walkDir(fileSystem, '.')) {
      names.add(name);
      if (entry.isDirectory) folders.add(name);
      else if (entry.type === 'file') files.add(name);
      else if (entry.type === 'symlink') {
        links.add(name);
        if (await isLinkToFile(join(directory, name))) files.add(name);
      }
    }
  } catch (error) {
    if (!isMissingRoot(error)) throw error;
  }
  return new FolderListing(directory, names, folders, files, links);
}

// A folder below the root that goes away during the walk is no missing root:
// the listing would miss names that the disk had.
function isMissingRoot(error: unknown): boolean {
  return (
    error instanceof FileNotFoundError &&
    error.path === '.' &&
    isErrno(error.cause, 'ENOENT')
  );
}

// What the system says of a link that leads nowhere: a name on the way is not
// there, is below a file, leads back to itself, or is too long for any file.
const NOWHERE = ['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG'];

async function isLinkToFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    // Of any other error, such as EACCES, a file can be there, as a read takes
    // it, and the error comes out when the write opens or follows the link.
    return !NOWHERE.some((code) => isErrno(error, code));
  }
}

function nameIn(directory: string, path: string): string {
  return relative(directory, path).replaceAll(sep, '/');
}
