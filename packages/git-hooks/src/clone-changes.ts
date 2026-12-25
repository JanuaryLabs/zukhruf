import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readlink,
  rm,
  symlink,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { type RunGit, gitIn } from './git.ts';
import type { DiffEntry } from './tree.ts';

// The paths that a work wrote in a private clone, as diff entries against
// the commit that the clone checked out: new, modified and deleted files and
// links. A path that .gitignore names is not one.
export async function written(
  git: RunGit,
  folder: string,
): Promise<DiffEntry[]> {
  const status = await git(
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--no-renames',
  );
  const entries: DiffEntry[] = [];
  for (const record of status.split('\0')) {
    if (record === '') continue;
    const code = record.slice(0, 2);
    const path = record.slice(3);
    if (code.includes('D')) {
      entries.push({ change: 'deleted', path });
      continue;
    }
    const kind = (await lstat(join(folder, path))).isSymbolicLink()
      ? 'link'
      : 'file';
    const change =
      code === '??'
        ? 'added'
        : code.includes('T')
          ? 'type-changed'
          : 'modified';
    entries.push({ change, path, kind });
  }
  return entries;
}

// Writes the file or link at `source` into the object store of the repo at
// `root`, as the content of `path`, and gives its mode and object.
export async function store(
  root: string,
  environment: NodeJS.ProcessEnv,
  path: string,
  source: string,
): Promise<{ mode: string; object: string }> {
  const stats = await lstat(source);
  if (stats.isSymbolicLink())
    return {
      mode: '120000',
      object: (
        await gitIn(root, environment, await readlink(source))(
          'hash-object',
          '-w',
          '--stdin',
        )
      ).trim(),
    };
  return {
    mode: (stats.mode & 0o111) === 0 ? '100644' : '100755',
    object: (
      await gitIn(root, environment)(
        'hash-object',
        '-w',
        `--path=${path}`,
        '--',
        source,
      )
    ).trim(),
  };
}

// Writes the file or link at `source` to `destination`, with its executable
// bit.
export async function place(
  source: string,
  destination: string,
): Promise<void> {
  await mkdir(dirname(destination), { recursive: true });
  await rm(destination, { force: true });
  const stats = await lstat(source);
  if (stats.isSymbolicLink())
    return symlink(await readlink(source), destination);
  await copyFile(source, destination);
  await chmod(destination, stats.mode & 0o777);
}
