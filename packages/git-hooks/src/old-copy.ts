import type { BigIntStats } from 'node:fs';
import { lstat, readdir, readlink, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { isErrno, isMissingFileError } from '@zukhruf/fs';
import { ExitError } from '@zukhruf/process';

import { place } from './clone-changes.ts';
import { type RunGit, gitIn } from './git.ts';

// The mode and the object of a path in a tree or in the index.
export interface Entry {
  readonly mode: string;
  readonly object: string;
}

// A path whose working-tree copy is to get new content: the new file or
// link at `source`, or no file when `source` is undefined.
export interface Placement {
  readonly path: string;
  readonly source: string | undefined;
}

// The working-tree copy of one path, as it was read.
type Copy =
  // No file at the path, or a file where a folder of the path should be.
  | { readonly kind: 'none' }
  // A file or a link: its object as git would store it, and its stats when
  // it was read, so a later edit shows.
  | {
      readonly kind: 'object';
      readonly object: string;
      readonly stats: BigIntStats;
    }
  // A folder, and the paths of the files and links under it.
  | { readonly kind: 'folder'; readonly files: readonly string[] }
  // A path that git cannot read: no access, or not a file, a link or a
  // folder. It counts as changed by someone else.
  | { readonly kind: 'unreadable' };

// The mode and the object of each path in the tree of `sha`. The whole tree
// is read, so no path goes into the arguments of git.
export async function treeEntries(
  git: RunGit,
  sha: string,
): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>();
  for (const record of (
    await git('ls-tree', '-r', '-z', '--full-tree', sha)
  ).split('\0')) {
    if (record === '') continue;
    // `<mode> SP <type> SP <object> TAB <path>`
    const tab = record.indexOf('\t');
    const [mode = '', , object = ''] = record.slice(0, tab).split(' ');
    entries.set(record.slice(tab + 1), { mode, object });
  }
  return entries;
}

// The mode and the object of each path in the index, at stage 0. The whole
// index is read, so no path goes into the arguments of git.
export async function indexEntries(git: RunGit): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>();
  for (const record of (await git('ls-files', '-s', '-z')).split('\0')) {
    if (record === '') continue;
    // `<mode> SP <object> SP <stage> TAB <path>`
    const tab = record.indexOf('\t');
    const [mode = '', object = '', stage = ''] = record
      .slice(0, tab)
      .split(' ');
    if (stage === '0') entries.set(record.slice(tab + 1), { mode, object });
  }
  return entries;
}

// The working tree of the repo at `root`, whose files git hashes with
// `environment`.
export class WorkingTree {
  readonly #root: string;
  readonly #environment: NodeJS.ProcessEnv;

  constructor(root: string, environment: NodeJS.ProcessEnv) {
    this.#root = root;
    this.#environment = environment;
  }

  // Reads the working-tree copy of each path. `old`
  // holds every old entry, not only those of `paths`, so a folder can be
  // told apart from the old files under it. Each file is hashed in one run
  // of `git hash-object --stdin-paths`, with the filters of its path; a link
  // is hashed from its target, as git stores it.
  async copies(
    paths: readonly string[],
    old: ReadonlyMap<string, Entry>,
  ): Promise<WorkingCopies> {
    const copies = new Map<string, Copy>();
    const files: { path: string; stats: BigIntStats }[] = [];
    for (const path of paths) {
      const file = join(this.#root, path);
      let stats: BigIntStats;
      try {
        stats = await lstat(file, { bigint: true });
      } catch (error) {
        if (isMissingFileError(error)) {
          copies.set(path, { kind: 'none' });
          continue;
        }
        if (isErrno(error, 'EACCES')) {
          copies.set(path, { kind: 'unreadable' });
          continue;
        }
        throw error;
      }
      if (stats.isDirectory()) copies.set(path, await folder(this.#root, path));
      else if (stats.isSymbolicLink())
        copies.set(path, {
          kind: 'object',
          object: (
            await gitIn(
              this.#root,
              this.#environment,
              await readlink(file),
            )('hash-object', '--stdin')
          ).trim(),
          stats,
        });
      else if (stats.isFile()) files.push({ path, stats });
      else copies.set(path, { kind: 'unreadable' });
    }
    const objects = await hashFiles(
      this.#root,
      this.#environment,
      files.map(({ path }) => path),
    );
    for (const [index, { path, stats }] of files.entries()) {
      const object = objects[index];
      copies.set(
        path,
        object === undefined
          ? { kind: 'unreadable' }
          : { kind: 'object', object, stats },
      );
    }
    return new WorkingCopies(this.#root, old, copies);
  }
}

// The working-tree copies of some paths, read once, and the old entries that
// a copy must equal to be the old copy. A hook writes a copy only while it is
// still the old copy, because another session may be editing the file:
// `generate` over the staged tree, `commitToBranch` and `mergeUpstream` after
// their commit moved the branch.
export class WorkingCopies {
  readonly #root: string;
  readonly #old: ReadonlyMap<string, Entry>;
  readonly #copies: ReadonlyMap<string, Copy>;

  constructor(
    root: string,
    old: ReadonlyMap<string, Entry>,
    copies: ReadonlyMap<string, Copy>,
  ) {
    this.#root = root;
    this.#old = old;
    this.#copies = copies;
  }

  // Whether the copy of `path` was the old copy when it was read: the old
  // object, no file where the old tree has none, or a folder where the old
  // tree has none and that holds only old files, which the change removes.
  isOld(path: string): boolean {
    const copy = this.#copies.get(path);
    const before = this.#old.get(path)?.object;
    switch (copy?.kind) {
      case undefined:
        throw new Error(`the working-tree copy of ${path} was not read`);
      case 'none':
        return before === undefined;
      case 'object':
        return copy.object === before;
      case 'folder':
        return (
          before === undefined &&
          copy.files.every((file) => this.#old.has(file))
        );
      case 'unreadable':
        return false;
    }
  }

  // Writes each placement whose copy was the old copy when it was read and
  // has not changed since, deletions first, so a folder that the change
  // empties can become a file. Each other path is left, and so is a path
  // that the file system refuses: nothing throws after the branch moved.
  async place(
    placements: readonly Placement[],
  ): Promise<{ placed: string[]; left: string[] }> {
    const placed: string[] = [];
    const left: string[] = [];
    const ordered = [
      ...placements.filter(({ source }) => source === undefined),
      ...placements.filter(({ source }) => source !== undefined),
    ];
    for (const { path, source } of ordered) {
      const copy = this.#copies.get(path);
      if (
        copy === undefined ||
        !this.isOld(path) ||
        !(await this.#unchanged(path, copy))
      ) {
        left.push(path);
        continue;
      }
      const file = join(this.#root, path);
      try {
        if (copy.kind === 'folder')
          await rm(file, { recursive: true, force: true });
        if (source === undefined) await rm(file, { force: true });
        else await place(source, file);
        placed.push(path);
      } catch (error) {
        if (!refused(error)) throw error;
        left.push(path);
      }
    }
    return { placed, left };
  }

  // Whether the copy at `path` is still the one that was read: the same
  // file by its stats, still no file, or a folder that holds no file now
  // that the old files under it were deleted.
  async #unchanged(path: string, copy: Copy): Promise<boolean> {
    const file = join(this.#root, path);
    let stats: BigIntStats;
    try {
      stats = await lstat(file, { bigint: true });
    } catch (error) {
      if (isMissingFileError(error)) return copy.kind === 'none';
      if (refused(error)) return false;
      throw error;
    }
    switch (copy.kind) {
      case 'none':
      case 'unreadable':
        return false;
      case 'folder': {
        if (!stats.isDirectory()) return false;
        const now = await folder(this.#root, path);
        return now.kind === 'folder' && now.files.length === 0;
      }
      case 'object':
        return (
          stats.ino === copy.stats.ino &&
          stats.size === copy.stats.size &&
          stats.mtimeNs === copy.stats.mtimeNs &&
          stats.ctimeNs === copy.stats.ctimeNs
        );
    }
  }
}

// The files and links under the folder at `path`, as paths of the repo.
async function folder(root: string, path: string): Promise<Copy> {
  try {
    const entries = await readdir(join(root, path), {
      recursive: true,
      withFileTypes: true,
    });
    return {
      kind: 'folder',
      files: entries
        .filter((entry) => !entry.isDirectory())
        .map((entry) =>
          relative(root, join(entry.parentPath, entry.name))
            .split('\\')
            .join('/'),
        ),
    };
  } catch (error) {
    if (refused(error)) return { kind: 'unreadable' };
    throw error;
  }
}

// The object of each file as git would store it at its path, in one run of
// git, or undefined for a file that git could not read. The paths go to the
// standard input, never into the arguments. When the batch fails, each file
// is hashed by itself, so one unreadable file does not hide the others.
async function hashFiles(
  root: string,
  environment: NodeJS.ProcessEnv,
  paths: readonly string[],
): Promise<(string | undefined)[]> {
  if (paths.length === 0) return [];
  const run = (input: readonly string[]) =>
    gitIn(
      root,
      environment,
      input.map((path) => `${quoted(path)}\n`).join(''),
    )('hash-object', '--stdin-paths');
  try {
    return (await run(paths)).split('\n').slice(0, paths.length);
  } catch (error) {
    if (!(error instanceof ExitError)) throw error;
  }
  const objects: (string | undefined)[] = [];
  for (const path of paths) {
    try {
      objects.push((await run([path])).trim());
    } catch (error) {
      if (!(error instanceof ExitError)) throw error;
      objects.push(undefined);
    }
  }
  return objects;
}

// A path as a line of `git hash-object --stdin-paths`, which reads a line
// that starts with a quote as a C-quoted path.
function quoted(path: string): string {
  if (!/[\n"\\]/.test(path)) return path;
  return `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;
}

// A file-system error that leaves a path to its owner: no access, or a
// file or a folder in the way.
function refused(error: unknown): boolean {
  return ['EACCES', 'EPERM', 'EEXIST', 'ENOTDIR', 'EISDIR', 'ENOTEMPTY'].some(
    (code) => isErrno(error, code),
  );
}
