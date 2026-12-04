import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { ExitError } from '@zukhruf/process';

import { place, store, written } from './clone-changes.ts';
import { type Git, gitIn } from './git.ts';
import { PrivateSnapshot } from './snapshot/snapshot.ts';
import type { Snapshots } from './snapshot/snapshots.ts';

// The branch that HEAD is on, and the commit that it names.
export interface Branch {
  // The full name of the ref, such as `refs/heads/main`.
  readonly ref: string;
  readonly sha: string;
}

// What `commitToBranch` did. Only `committed` wrote to the repo.
export type BranchCommit =
  // A path that the work may write differs from the commit of the branch in
  // the index or in the working tree: another session is changing it.
  | { readonly kind: 'uncommitted'; readonly paths: readonly string[] }
  // The work changed none of the paths.
  | { readonly kind: 'unchanged' }
  // The branch no longer named the commit when the new commit was to go on
  // it: another session committed while the work ran.
  | { readonly kind: 'moved'; readonly reason: string }
  | {
      readonly kind: 'committed';
      readonly sha: string;
      // The paths that the commit changed.
      readonly paths: readonly string[];
      // The paths whose working-tree copy got the new content.
      readonly placed: readonly string[];
      // Each copy in the index or the working tree that another session
      // changed while the work ran, so it kept that copy.
      readonly notices: readonly string[];
    };

export interface BranchCommitOptions {
  // The repo at `root`, with the hook environment.
  readonly root: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly snapshots: Snapshots;
  readonly branch: Branch;
  // The paths that `work` writes, each a file of the commit. They are
  // checked before the work; each other path that it writes, after it.
  readonly paths: readonly string[];
  readonly message: string;
  readonly work: (snapshot: PrivateSnapshot) => Promise<void>;
}

// Runs `work` in a private snapshot of the commit of `branch`, and commits
// each path that it wrote there (new, modified and deleted files) on top of
// that commit, as a commit of its own, without the index or the working tree.
// The branch moves to the new commit only when it still names the old one
// (`git update-ref` compares and swaps). Then the index and the working-tree
// copy of each path get the new content, each only when it is still the old
// copy, as `generate` writes a generated file: other sessions can edit them
// while the hook runs. Each path must equal the commit in the index and the
// working tree: `paths` before the work, and each other path that the work
// wrote after it.
export async function commitToBranch({
  root,
  environment,
  snapshots,
  branch,
  paths,
  message,
  work,
}: BranchCommitOptions): Promise<BranchCommit> {
  const git = gitIn(root, environment);
  const uncommitted = await changedFrom(git, root, branch.sha, paths);
  if (uncommitted.length > 0)
    return { kind: 'uncommitted', paths: uncommitted };
  await using clone = await snapshots.openPrivate(
    branch.sha,
    branch.sha.slice(0, 7),
  );
  await work(new PrivateSnapshot(clone));
  // The snapshot links its packages in node_modules folders, which the
  // .gitignore of a repo that does not name node_modules would not hide.
  const entries = (
    await written(gitIn(clone.folder, clone.environment), clone.folder)
  ).filter(({ path }) => !path.split('/').includes('node_modules'));
  if (entries.length === 0) return { kind: 'unchanged' };
  const writtenPaths = entries.map(({ path }) => path);
  const found = await changedFrom(
    git,
    root,
    branch.sha,
    writtenPaths.filter((path) => !paths.includes(path)),
  );
  if (found.length > 0) return { kind: 'uncommitted', paths: found };
  const old = await objects(git, branch.sha, writtenPaths);
  const changed: Changed[] = [];
  for (const entry of entries) {
    const before = old.get(entry.path)?.object;
    if (entry.change === 'deleted') {
      changed.push({
        path: entry.path,
        source: undefined,
        before,
        line: `0 ${'0'.repeat(branch.sha.length)}\t${entry.path}`,
      });
      continue;
    }
    const source = join(clone.folder, entry.path);
    const { mode, object } = await store(root, environment, entry.path, source);
    changed.push({
      path: entry.path,
      source,
      before,
      line: `${mode} ${object}\t${entry.path}`,
    });
  }
  const commit = await commitOf(
    git,
    root,
    environment,
    branch,
    changed.map(({ line }) => line),
    message,
  );
  try {
    await git(
      'update-ref',
      '-m',
      `git-hooks: ${message}`,
      branch.ref,
      commit,
      branch.sha,
    );
  } catch (error) {
    if (error instanceof ExitError)
      return { kind: 'moved', reason: error.stderr.trim() };
    throw error;
  }
  const notices = await stage(git, root, environment, changed);
  const placed: string[] = [];
  for (const { path, source, before } of changed) {
    if ((await workingObject(git, root, path)) !== before) {
      notices.push(
        `left the working-tree copy of ${path}: it has edits that are not committed`,
      );
      continue;
    }
    if (source === undefined) await rm(join(root, path), { force: true });
    else await place(source, join(root, path));
    placed.push(path);
  }
  return {
    kind: 'committed',
    sha: commit,
    paths: changed.map(({ path }) => path),
    placed,
    notices,
  };
}

// A path that the work changed: its file in the snapshot, or undefined when
// the work deleted it; its old object, or undefined when the work added it;
// and its new entry for `git update-index --index-info`.
interface Changed {
  readonly path: string;
  readonly source: string | undefined;
  readonly before: string | undefined;
  readonly line: string;
}

// Gives the index the new entry of each path whose index entry is still the
// old object, and names the others.
async function stage(
  git: Git,
  root: string,
  environment: NodeJS.ProcessEnv,
  changed: readonly Changed[],
): Promise<string[]> {
  const indexed = await indexObjects(
    git,
    changed.map(({ path }) => path),
  );
  const notices: string[] = [];
  const lines: string[] = [];
  for (const { path, before, line } of changed)
    if (indexed.get(path) === before) lines.push(line);
    else
      notices.push(
        `left the index entry of ${path}: another session staged a change to it`,
      );
  if (lines.length === 0) return notices;
  try {
    await gitIn(
      root,
      environment,
      `${lines.join('\n')}\n`,
    )('update-index', '--index-info');
  } catch (error) {
    if (!(error instanceof ExitError) || !/index\.lock/.test(error.message))
      throw error;
    notices.push(
      `another git process held the lock of the index, so the index keeps the old copies; run git restore --staged ${changed.map(({ path }) => path).join(' ')}`,
    );
  }
  return notices;
}

// The paths that differ from `sha` in the index or in the working tree. A
// path that `sha` does not have differs when a file is there.
async function changedFrom(
  git: Git,
  root: string,
  sha: string,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const names = (output: string) =>
    output.split('\0').filter((path) => path !== '');
  const changed = new Set([
    ...names(await git('diff', '--name-only', '-z', sha, '--', ...paths)),
    ...names(
      await git('diff', '--cached', '--name-only', '-z', sha, '--', ...paths),
    ),
  ]);
  const committed = await objects(git, sha, paths);
  for (const path of paths)
    if (
      !committed.has(path) &&
      (await workingObject(git, root, path)) !== undefined
    )
      changed.add(path);
  return paths.filter((path) => changed.has(path));
}

// The mode and the object of each path in the tree of `sha`.
async function objects(
  git: Git,
  sha: string,
  paths: readonly string[],
): Promise<Map<string, { mode: string; object: string }>> {
  const listed = new Map<string, { mode: string; object: string }>();
  for (const record of (
    await git('ls-tree', '-z', '--full-tree', sha, '--', ...paths)
  ).split('\0')) {
    if (record === '') continue;
    // `<mode> SP <type> SP <object> TAB <path>`
    const tab = record.indexOf('\t');
    const [mode = '', , object = ''] = record.slice(0, tab).split(' ');
    listed.set(record.slice(tab + 1), { mode, object });
  }
  return listed;
}

// The object of each path in the index, at stage 0.
async function indexObjects(
  git: Git,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const indexed = new Map<string, string>();
  for (const record of (
    await git('ls-files', '-s', '-z', '--', ...paths)
  ).split('\0')) {
    if (record === '') continue;
    // `<mode> SP <object> SP <stage> TAB <path>`
    const tab = record.indexOf('\t');
    const [, object = '', stage = ''] = record.slice(0, tab).split(' ');
    if (stage === '0') indexed.set(record.slice(tab + 1), object);
  }
  return indexed;
}

// The object of the working-tree copy of `path` as git would store it, or
// undefined when there is none.
async function workingObject(
  git: Git,
  root: string,
  path: string,
): Promise<string | undefined> {
  const file = join(root, path);
  try {
    await lstat(file);
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return undefined;
    throw error;
  }
  return (await git('hash-object', `--path=${path}`, '--', file)).trim();
}

// A commit of the tree of `branch` with `lines` (`<mode> SP <object> TAB
// <path>`) in it, with the commit of `branch` as its parent. The tree is
// written from a private index, so the index of the repo does not change.
async function commitOf(
  git: Git,
  root: string,
  environment: NodeJS.ProcessEnv,
  branch: Branch,
  lines: readonly string[],
  message: string,
): Promise<string> {
  await using folder = await new TemporaryFiles().directory('git-hooks-index-');
  const index = { ...environment, GIT_INDEX_FILE: join(folder.path, 'index') };
  await gitIn(root, index)('read-tree', branch.sha);
  await gitIn(
    root,
    index,
    `${lines.join('\n')}\n`,
  )('update-index', '--index-info');
  const tree = (await gitIn(root, index)('write-tree')).trim();
  return (
    await git('commit-tree', tree, '-p', branch.sha, '-m', message)
  ).trim();
}
