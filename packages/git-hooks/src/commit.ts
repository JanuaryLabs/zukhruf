import { copyFile, readFile, realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { ExitError } from '@zukhruf/process';

import { store, written } from './clone-changes.ts';
import { type RunGit, gitIn } from './git.ts';
import { type Placement, WorkingTree, indexEntries } from './old-copy.ts';
import { Repository } from './repository.ts';
import { PackagedSnapshot, Snapshot } from './snapshot/snapshot.ts';
import type { Snapshots } from './snapshot/snapshots.ts';
import { type DiffEntry, type Tree, changesBetween, matches } from './tree.ts';

// The author and the committer of the commit that the hook writes from the
// staged tree. They do not change, so one tree and one parent give one commit.
const stagedCommitter = {
  GIT_AUTHOR_NAME: 'git-hooks',
  GIT_AUTHOR_EMAIL: 'git-hooks@localhost',
  GIT_AUTHOR_DATE: '@0 +0000',
  GIT_COMMITTER_NAME: 'git-hooks',
  GIT_COMMITTER_EMAIL: 'git-hooks@localhost',
  GIT_COMMITTER_DATE: '@0 +0000',
};

// What `generate` did with the files that its work wrote. A commit that names
// its paths (`git commit --only`, `git commit <paths>`) commits a temporary
// index that the hook cannot add to, so there the files are not staged.
export type Generated =
  | { readonly kind: 'staged'; readonly entries: readonly DiffEntry[] }
  | {
      readonly kind: 'not-staged';
      readonly entries: readonly DiffEntry[];
      readonly reason: string;
    };

export interface StagedCommitOptions {
  // The top of the working tree: the folder where git runs the hook.
  readonly root: string;
  // The hook environment, for the git commands on the repo.
  readonly environment: NodeJS.ProcessEnv;
  // The snapshots of the hook, which the runner deletes at the end.
  readonly snapshots: Snapshots;
}

export interface CommitOptions extends StagedCommitOptions {
  // Prints a line under the current step, such as a working-tree copy that
  // generate left alone.
  readonly notice: (message: string) => void;
  // Gets the staged tree after each generate that staged files.
  readonly generated: (tree: string) => void;
}

// The staged commit: the index of the repo at `root`. Each read of a staged
// file goes to its staged copy, never to the working tree, because other
// sessions can edit the working tree while the hook runs. The git commands get
// the hook environment, so git keeps the index that `git commit` gave the hook
// in GIT_INDEX_FILE. Each tool gets the tool environment, which the host
// computes, in the snapshots of the hook.
export class StagedCommit {
  protected readonly root: string;
  protected readonly environment: NodeJS.ProcessEnv;
  protected readonly snapshots: Snapshots;
  protected readonly git: RunGit;
  readonly #repository: Repository;

  constructor({ root, environment, snapshots }: StagedCommitOptions) {
    this.root = root;
    this.environment = environment;
    this.snapshots = snapshots;
    this.git = gitIn(root, environment);
    this.#repository = new Repository(root, environment);
  }

  // The folder where the repo installed its packages: the top of the working
  // tree, a real path, as git runs the hook there. No commit holds
  // node_modules, so a step that checks the install reads it here.
  get installRoot(): string {
    return this.root;
  }

  // The common folder of the repo, a real path: the .git folder of its main
  // checkout, which each worktree of the repo shares, so it names the repo
  // whichever checkout commits.
  async gitCommonDirectory(): Promise<string> {
    return await realpath(
      (
        await this.git(
          'rev-parse',
          '--path-format=absolute',
          '--git-common-dir',
        )
      ).trim(),
    );
  }

  // The staged tree: the tree that `git write-tree` writes from the index of
  // the hook. Each call writes the tree of the index as it is then.
  async tree(): Promise<Tree> {
    return this.#repository.tree(await this.stagedTree());
  }

  // The diff entries from the tree of HEAD to the staged tree. A first commit
  // diffs from the empty tree.
  async changes(): Promise<readonly DiffEntry[]> {
    return changesBetween(
      this.git,
      await this.#revision('HEAD^{tree}'),
      await this.stagedTree(),
    );
  }

  // The paths whose staged content differs from every parent of the commit. A
  // merge takes the other paths as a parent has them, so the commit that
  // changed them answers for them. With more than two trees, git diff gives a
  // combined diff, which lists only the paths that differ from each parent.
  async ownPaths(): Promise<readonly string[]> {
    const merged = await this.#mergeHeads();
    if (merged.length === 0)
      return (await this.changes()).map(({ path }) => path);
    const output = await this.git(
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      await this.stagedTree(),
      'HEAD',
      ...merged,
      '--',
    );
    return output.split('\0').filter((path) => path !== '');
  }

  // Whether the commit ends a merge: git has a merge in progress.
  async isMerge(): Promise<boolean> {
    return (await this.#mergeHeads()).length > 0;
  }

  // Whether a diff entry of the commit matches one of the globs. A deleted
  // path counts, so a commit that only deletes a file that a step watches
  // still starts the step.
  async touches(globs: readonly string[]): Promise<boolean> {
    return (await this.changes()).some(({ path }) => matches(path, globs));
  }

  // The snapshot of the staged tree: a checkout of a commit that the hook
  // writes from the staged tree, with HEAD as its parent. The steps of one run
  // of the hook share one snapshot of one tree. With packages, it also has a
  // node_modules from the install of the staged lockfile.
  snapshot(options?: { readonly packages?: false }): Promise<Snapshot>;
  snapshot(options: { readonly packages: true }): Promise<PackagedSnapshot>;
  async snapshot({
    packages = false,
  }: { readonly packages?: boolean } = {}): Promise<Snapshot> {
    const clone = await this.snapshots.open(
      await this.stagedCommit(),
      'the staged commit',
      packages,
    );
    return packages ? new PackagedSnapshot(clone) : new Snapshot(clone);
  }

  // `git write-tree` takes the lock of the index, to keep the trees that it
  // wrote, and fails while another process holds it: a peer's `git add`, or
  // the `git status` of an editor. A plain `git commit` does not lock the
  // index while the hook runs. So the tree is written from a private copy of
  // the index of the hook. No index file is an empty index.
  protected async stagedTree(): Promise<string> {
    await using copy = await new TemporaryFiles().directory('git-hooks-index-');
    const index = join(copy.path, 'index');
    try {
      await copyFile(
        resolve(
          this.root,
          (await this.git('rev-parse', '--git-path', 'index')).trim(),
        ),
        index,
      );
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
    }
    return (
      await gitIn(this.root, { ...this.environment, GIT_INDEX_FILE: index })(
        'write-tree',
      )
    ).trim();
  }

  // A commit of the staged tree, with HEAD as its parent, that no ref holds.
  // `git gc` prunes it.
  protected async stagedCommit(): Promise<string> {
    const parent = await this.#revision('HEAD');
    const tree = await this.stagedTree();
    return (
      await gitIn(this.root, { ...this.environment, ...stagedCommitter })(
        'commit-tree',
        '--no-gpg-sign',
        '-m',
        'the staged tree',
        ...(parent === undefined ? [] : ['-p', parent]),
        tree,
      )
    ).trim();
  }

  // The commits that the merge in progress brings in, or none. An octopus
  // merge has several, and `git rev-parse MERGE_HEAD` gives only the first, so
  // the file is read.
  async #mergeHeads(): Promise<readonly string[]> {
    const file = await this.git('rev-parse', '--git-path', 'MERGE_HEAD');
    try {
      const heads = await readFile(resolve(this.root, file.trim()), 'utf8');
      return heads.trim().split('\n');
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    }
  }

  // The object that `revision` names, or undefined before the first commit.
  async #revision(revision: string): Promise<string | undefined> {
    try {
      return (
        await this.git('rev-parse', '--verify', '--quiet', revision)
      ).trim();
    } catch (error) {
      // With --quiet, rev-parse exits with 1 and says nothing when HEAD names
      // no commit yet.
      if (error instanceof ExitError && error.end.exitCode === 1)
        return undefined;
      throw error;
    }
  }
}

// The staged commit of a pre-commit hook, which can also stage what a step
// generates. git commits the index after the pre-commit hook, so a file that
// generate stages is in the commit.
export class Commit extends StagedCommit {
  readonly #notice: (message: string) => void;
  readonly #generated: (tree: string) => void;

  constructor({ notice, generated, ...staged }: CommitOptions) {
    super(staged);
    this.#notice = notice;
    this.#generated = generated;
  }

  // Runs `work` in a private snapshot of the staged commit, with packages,
  // and stages each file that the work changed there and that matches one of
  // the globs: new, modified and deleted files, links and the executable bit
  // as written. The index of the hook gets them; the working-tree copy of a
  // file changes too, but only when it is still the old staged copy, because
  // another session may be editing it. `work` fails by throwing, and then
  // nothing is staged.
  async generate(
    globs: readonly string[],
    work: (snapshot: PackagedSnapshot) => Promise<void>,
  ): Promise<Generated> {
    await using clone = await this.snapshots.openPrivate(
      await this.stagedCommit(),
      'the staged commit',
    );
    await work(new PackagedSnapshot(clone));
    const entries = (
      await written(gitIn(clone.folder, clone.environment), clone.folder)
    ).filter(({ path }) => matches(path, globs));
    if (entries.length === 0) return { kind: 'staged', entries };
    const staged = await indexEntries(this.git);
    const copies = await new WorkingTree(this.root, this.environment).copies(
      entries.map(({ path }) => path),
      staged,
    );
    const lines: string[] = [];
    const placements: Placement[] = [];
    for (const entry of entries) {
      if (entry.change === 'deleted') {
        lines.push(
          `0 ${'0'.repeat(this.#nullLength(staged.get(entry.path)?.object))}\t${entry.path}`,
        );
        placements.push({ path: entry.path, source: undefined });
        continue;
      }
      const source = join(clone.folder, entry.path);
      const { mode, object } = await store(
        this.root,
        this.environment,
        entry.path,
        source,
      );
      lines.push(`${mode} ${object}\t${entry.path}`);
      placements.push({ path: entry.path, source });
    }
    for (const path of (await copies.place(placements)).left)
      this.#leftAlone(path);
    if (isPartialCommit(this.environment))
      return {
        kind: 'not-staged',
        entries,
        reason: [
          'this commit names its paths (git commit --only or git commit <paths>), so the hook cannot stage what it generated:',
          ...entries.map(({ path }) => `  ${path}`),
          `Commit them with your paths: git commit --only <your paths> ${entries.map(({ path }) => path).join(' ')}`,
        ].join('\n'),
      };
    await this.#updateIndex(`${lines.join('\n')}\n`);
    this.#generated(await this.stagedTree());
    return { kind: 'staged', entries };
  }

  // A null object id is all zeros, as long as the ids of the repo: 40 for
  // SHA-1, 64 for SHA-256.
  #nullLength(staged: string | undefined): number {
    return staged?.length ?? 40;
  }

  #leftAlone(path: string): void {
    this.#notice(
      `left the working-tree copy of ${path}: it has edits that are not staged`,
    );
  }

  // One update of the index of the hook. It takes the lock of the index, so
  // it fails while a peer's git command holds it.
  async #updateIndex(info: string): Promise<void> {
    try {
      await gitIn(
        this.root,
        this.environment,
        info,
      )('update-index', '--index-info');
    } catch (error) {
      if (Error.isError(error) && /index\.lock/.test(error.message))
        throw new Error(
          'another git process holds the lock of the index, so the hook could not stage what it generated; commit again',
          { cause: error },
        );
      throw error;
    }
  }
}

// git runs the pre-commit hook of `git commit --only` or `git commit <paths>`
// with a temporary index, `next-index-<pid>.lock`, that it commits and then
// drops. A file staged there is in the commit, but the index of the repo does
// not get it, so the next commit would undo it. The name is the only sign of
// that mode: a predicting check, because no harmless trial tells the modes
// apart.
function isPartialCommit(environment: NodeJS.ProcessEnv): boolean {
  return basename(environment.GIT_INDEX_FILE ?? '').startsWith('next-index-');
}
