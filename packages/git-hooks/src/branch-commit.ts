import { open, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { delay } from '@zukhruf/async';
import { TemporaryFiles, createExclusive, isErrno } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { store, written } from './clone-changes.ts';
import { type RunGit, gitIn } from './git.ts';
import {
  type Entry,
  type Placement,
  type WorkingCopies,
  WorkingTree,
  indexEntries,
  treeEntries,
} from './old-copy.ts';
import { PrivateSnapshot } from './snapshot/snapshot.ts';
import type { PrivateSnapshotClone, Snapshots } from './snapshot/snapshots.ts';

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
  // The pre-commit hook of the repo exited with an error on the change, so
  // nothing is committed. `output` is what the hook printed.
  | { readonly kind: 'refused'; readonly output: string }
  // The branch no longer named the commit when the new commit was to go on
  // it: another session committed while the work ran.
  | { readonly kind: 'moved'; readonly reason: string }
  // Another git command held index.lock, so nothing is committed.
  | { readonly kind: 'busy' }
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
  // Gives the message of the commit.
  readonly work: (snapshot: PrivateSnapshot) => Promise<string>;
}

// Runs `work` in a private snapshot of the commit of `branch`, then the
// pre-commit hook of the repo there on what the work wrote (`preCommit`), and
// commits each path that the work and the hook wrote there (new, modified and
// deleted files) on top of that commit, as a commit of its own, without the
// index or the working tree.
// Under the lock of the index, the index entry of each path gets the new
// content when it is still the old object, and the branch moves to the new
// commit only when it still names the old one (`git update-ref` compares and
// swaps). Then the working-tree copy of each path gets the new content when
// it is still the old copy (`WorkingCopies`): other sessions can edit it
// while the hook runs. See `advance`.
// Each path must equal the commit in the index and the working tree: `paths`
// before the work, and each other path that the work wrote after it.
export async function commitToBranch({
  root,
  environment,
  snapshots,
  branch,
  paths,
  work,
}: BranchCommitOptions): Promise<BranchCommit> {
  const git = gitIn(root, environment);
  const old = await treeEntries(git, branch.sha);
  const before = await changedFrom(git, root, environment, old, paths);
  if (before.uncommitted.length > 0)
    return { kind: 'uncommitted', paths: before.uncommitted };
  await using clone = await snapshots.openPrivate(
    branch.sha,
    branch.sha.slice(0, 7),
  );
  const message = await work(new PrivateSnapshot(clone));
  // The snapshot links its packages in node_modules folders, which the
  // .gitignore of a repo that does not name node_modules would not hide.
  const changes = async () =>
    (
      await written(gitIn(clone.folder, clone.environment), clone.folder)
    ).filter(({ path }) => !path.split('/').includes('node_modules'));
  const worked = await changes();
  if (worked.length === 0) return { kind: 'unchanged' };
  const hook = await preCommit(
    root,
    environment,
    clone,
    worked.map(({ path }) => path),
  );
  if (hook.kind === 'refused') return hook;
  const entries = await changes();
  // Each copy is read again after the work, as late as can be before the
  // branch moves: a path of `paths` that changed while the work ran is left
  // with a notice, and any other path stops the commit.
  const after = await changedFrom(
    git,
    root,
    environment,
    old,
    entries.map(({ path }) => path),
  );
  const found = after.uncommitted.filter((path) => !paths.includes(path));
  if (found.length > 0) return { kind: 'uncommitted', paths: found };
  const changed: Changed[] = [];
  const placements: Placement[] = [];
  for (const entry of entries) {
    const before = old.get(entry.path)?.object;
    if (entry.change === 'deleted') {
      changed.push({
        path: entry.path,
        before,
        line: `0 ${'0'.repeat(branch.sha.length)}\t${entry.path}`,
      });
      placements.push({ path: entry.path, source: undefined });
      continue;
    }
    const source = join(clone.folder, entry.path);
    const { mode, object } = await store(root, environment, entry.path, source);
    changed.push({
      path: entry.path,
      before,
      line: `${mode} ${object}\t${entry.path}`,
    });
    placements.push({ path: entry.path, source });
  }
  const commit = await commitOf(
    root,
    environment,
    branch,
    changed.map(({ line }) => line),
    message,
  );
  const advanced = await advance(git, root, environment, {
    branch,
    commit,
    // git joins the lines of a reflog message, so it gets the subject alone.
    message: message.replace(/\n.*/s, ''),
    changed,
    copies: after.copies,
    placements,
  });
  if (advanced.kind === 'moved' || advanced.kind === 'busy') return advanced;
  return {
    kind: 'committed',
    sha: commit,
    paths: changed.map(({ path }) => path),
    placed: advanced.placed,
    notices: advanced.notices,
  };
}

// Stages `paths`, what a work wrote in the clone, in the index of the clone,
// and runs the pre-commit hook of the repo there, as `git commit` would run it
// on that change, and as `npm version` runs it on its own commit: so the steps
// of the hook judge the change as the staged commit, and each step that
// generates files stages them in the clone (ADR 0001), where the commit takes
// them. git runs the hook in the folder of the clone, so a relative
// core.hooksPath, such as `.husky`, names the hooks of the commit there.
async function preCommit(
  root: string,
  environment: NodeJS.ProcessEnv,
  clone: PrivateSnapshotClone,
  paths: readonly string[],
): Promise<
  { readonly kind: 'passed' } | Extract<BranchCommit, { kind: 'refused' }>
> {
  await gitIn(clone.folder, clone.environment, `${paths.join('\0')}\0`)(
    '--literal-pathspecs',
    'add',
    '--all',
    '--pathspec-from-file=-',
    '--pathspec-file-nul',
  );
  const hook = await new Command(
    'git',
    [
      '-c',
      `core.hooksPath=${await hooksFolder(root, environment)}`,
      'hook',
      'run',
      '--ignore-missing',
      'pre-commit',
    ],
    { env: clone.environment, clock: globalThis, cwd: clone.folder },
  ).run();
  if (hook.exitCode === 0) return { kind: 'passed' };
  return { kind: 'refused', output: `${hook.stdout}${hook.stderr}`.trim() };
}

// The folder of the hooks of the repo, as git reads it for a commit there:
// core.hooksPath, as the repo's config and the `-c` of the git command that
// ran the hook set it, and without one the `hooks` folder of the repo's git
// folder (git-config(1), core.hooksPath; `git config --get` exits with 1 when
// the key is not set).
async function hooksFolder(
  root: string,
  environment: NodeJS.ProcessEnv,
): Promise<string> {
  const configured = await yesOrNo(root, environment, [
    'config',
    '--type=path',
    '--get',
    'core.hooksPath',
  ]);
  if (configured.yes) return configured.stdout.trim();
  return (
    await gitIn(root, environment)(
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'hooks',
    )
  ).trim();
}

// The commit that `mergeUpstream` put on the branch.
export interface UpstreamAdvance {
  readonly sha: string;
  // The commits of the remote branch that the branch lacked.
  readonly count: number;
  // The paths that the commit changed from the old commit of the branch.
  readonly paths: readonly string[];
  // The paths whose working-tree copy got the new content.
  readonly placed: readonly string[];
  // Each copy in the index or the working tree that another session changed
  // while the merge ran, so it kept that copy.
  readonly notices: readonly string[];
}

// What `mergeUpstream` did. Only `merged` and `fastForwarded` wrote to the
// repo.
export type UpstreamMerge =
  // git fetch failed: no network, no access, or no such remote branch.
  | { readonly kind: 'fetchFailed'; readonly reason: string }
  // The branch has each commit of the remote branch.
  | { readonly kind: 'current' }
  // The merge conflicts in `paths`, so nothing is written.
  | {
      readonly kind: 'conflict';
      readonly paths: readonly string[];
      readonly count: number;
    }
  // A path that the merge changes differs from the commit of the branch in
  // the index or in the working tree: another session is changing it.
  | { readonly kind: 'uncommitted'; readonly paths: readonly string[] }
  // The branch no longer named its commit when the merge was to go on it.
  | { readonly kind: 'moved'; readonly reason: string }
  // Another git command held the lock of the index, so the branch did not
  // move and nothing is written.
  | { readonly kind: 'busy' }
  // The branch and the remote branch share no history: the remote history
  // was rewritten. Nothing is written.
  | { readonly kind: 'unrelated' }
  // The remote history was rewritten, and the branch holds `count` commits
  // of the old history: the remote branch dropped them, or holds rewritten
  // twins of them. Nothing is written.
  | { readonly kind: 'rewritten'; readonly count: number }
  // A merge commit with the commit of the branch and the remote branch as
  // its parents.
  | ({ readonly kind: 'merged' } & UpstreamAdvance)
  // The commit of the branch was an ancestor of the remote branch, so the
  // branch moved to the remote branch, as git pull fast-forwards.
  | ({ readonly kind: 'fastForwarded' } & UpstreamAdvance);

export interface UpstreamMergeOptions {
  // The repo at `root`, with the hook environment.
  readonly root: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly branch: Branch;
  // The name of the remote of the push, the first argument of the hook.
  readonly remote: string;
}

// Fetches the branch of the same name on `remote` into its remote-tracking
// ref, and merges it into `branch`, as `git pull --no-rebase` does, without
// the index or the working tree: `git merge-tree` writes the merged tree, and
// `git commit-tree` the merge commit, with the message of git pull. When the
// branch is an ancestor of the remote branch, the branch fast-forwards to it.
// It never brings back a history that the remote dropped: a remote branch
// that shares no history with the branch, a remote branch that no longer
// holds a commit that the remote-tracking ref named and the branch holds,
// or one whose commits include rewritten twins of commits of the branch.
// Each path that the merge changes must equal the commit of the branch in the
// index and the working tree. Then the same tail as `commitToBranch`
// (`advance`): under the lock of the index, the index entries and the branch
// move together, the branch by compare and swap, and then the working-tree
// copy of each path gets the new content when it is still the old copy.
export async function mergeUpstream({
  root,
  environment,
  branch,
  remote,
}: UpstreamMergeOptions): Promise<UpstreamMerge> {
  const git = gitIn(root, environment);
  const answer = (...args: string[]) => yesOrNo(root, environment, args);
  const name = branch.ref.replace(/^refs\/heads\//, '');
  // `Push.distanceFromUpstream` names the same ref (docs/copied-code.md).
  const tracking = `refs/remotes/${remote}/${name}`;
  // Exit code 1: no such ref yet, as before the first fetch.
  const previous = await answer('rev-parse', '--verify', '--quiet', tracking);
  try {
    await git(
      'fetch',
      '--quiet',
      '--no-tags',
      remote,
      `+${branch.ref}:${tracking}`,
    );
  } catch (error) {
    if (error instanceof ExitError)
      return { kind: 'fetchFailed', reason: error.stderr.trim() };
    throw error;
  }
  const upstream = (
    await git('rev-parse', '--verify', `${tracking}^{commit}`)
  ).trim();
  // Exit code 1: the two commits share no history. The remote history was
  // rewritten, and a merge would bring the old history back to it.
  const base = await answer('merge-base', branch.sha, upstream);
  if (!base.yes) return { kind: 'unrelated' };
  const dropped = await droppedCommits(
    root,
    environment,
    tracking,
    branch.sha,
    upstream,
    previous.yes ? [previous.stdout.trim()] : [],
  );
  if (dropped > 0) return { kind: 'rewritten', count: dropped };
  const common = base.stdout.trim();
  if (common === upstream) return { kind: 'current' };
  const count = Number(
    (await git('rev-list', '--count', `${branch.sha}..${upstream}`)).trim(),
  );
  const forward = common === branch.sha;
  let tree: string;
  if (forward)
    tree = (await git('rev-parse', '--verify', `${upstream}^{tree}`)).trim();
  else {
    const twins = await rewrittenTwins(root, environment, branch.sha, upstream);
    if (twins > 0) return { kind: 'rewritten', count: twins };
    // `<tree> NUL <conflicted path> NUL …`; the first line ends with a
    // newline in some versions of git.
    const merged = await answer(
      'merge-tree',
      '--write-tree',
      '--name-only',
      '--no-messages',
      '-z',
      branch.sha,
      upstream,
    );
    const [first = '', ...conflicted] = merged.stdout
      .split(/\0|\n/)
      .filter((field) => field !== '');
    if (!merged.yes)
      return { kind: 'conflict', paths: [...new Set(conflicted)], count };
    tree = first;
  }
  const paths = (
    await git(
      'diff-tree',
      '-r',
      '-z',
      '--name-only',
      '--no-renames',
      branch.sha,
      tree,
    )
  )
    .split('\0')
    .filter((path) => path !== '');
  const old = await treeEntries(git, branch.sha);
  const next = await treeEntries(git, tree);
  // A gitlink (mode 160000) names a commit of a submodule. As git pull does
  // without --recurse-submodules, the index gets it and the working tree of
  // the submodule stays, so its copy is neither read nor placed.
  const gitlinks = new Set(
    paths.filter(
      (path) =>
        old.get(path)?.mode === '160000' || next.get(path)?.mode === '160000',
    ),
  );
  const checked = await changedFrom(
    git,
    root,
    environment,
    old,
    paths,
    gitlinks,
  );
  if (checked.uncommitted.length > 0)
    return { kind: 'uncommitted', paths: checked.uncommitted };
  const message = `Merge branch '${name}' of ${mergeSource(
    (await git('remote', 'get-url', remote)).trim(),
  )}`;
  // The new files, written by git as a checkout writes them, with their
  // modes, links and filters, into a folder of their own.
  await using folder = await new TemporaryFiles().directory('git-hooks-merge-');
  const index = { ...environment, GIT_INDEX_FILE: join(folder.path, 'index') };
  await gitIn(root, index)('read-tree', tree);
  const files = join(folder.path, 'files');
  const placements: Placement[] = paths
    .filter((path) => !gitlinks.has(path))
    .map((path) => ({
      path,
      source: next.has(path) ? join(files, path) : undefined,
    }));
  const kept = placements.flatMap(({ path, source }) =>
    source === undefined ? [] : [path],
  );
  if (kept.length > 0)
    await gitIn(root, index, `${kept.join('\0')}\0`)(
      'checkout-index',
      '-z',
      '--stdin',
      `--prefix=${files}/`,
    );
  const changed: Changed[] = paths.map((path) => {
    const entry = next.get(path);
    return {
      path,
      before: old.get(path)?.object,
      line:
        entry === undefined
          ? `0 ${'0'.repeat(branch.sha.length)}\t${path}`
          : `${entry.mode} ${entry.object}\t${path}`,
    };
  });
  const commit = forward
    ? upstream
    : (
        await git(
          'commit-tree',
          tree,
          '-p',
          branch.sha,
          '-p',
          upstream,
          '-m',
          message,
        )
      ).trim();
  const advanced = await advance(git, root, environment, {
    branch,
    commit,
    message: forward ? `fast-forward to ${remote}/${name}` : message,
    changed,
    copies: checked.copies,
    placements,
  });
  if (advanced.kind !== 'advanced') return advanced;
  return {
    kind: forward ? 'fastForwarded' : 'merged',
    sha: commit,
    count,
    paths,
    placed: advanced.placed,
    notices: advanced.notices,
  };
}

// The number of commits of `head` that the remote dropped. Each value that
// the remote-tracking ref had before (its reflog, which git fetch and git
// push write, and its value before this fetch) that `head` holds and the
// remote branch no longer does marks a rewrite, and the commits that `head`
// holds under those values, and the remote branch lacks, are the old history.
// One `git rev-list` answers "an ancestor of `head`, and not of the remote
// branch" for every value at once.
async function droppedCommits(
  root: string,
  environment: NodeJS.ProcessEnv,
  tracking: string,
  head: string,
  upstream: string,
  earlier: readonly string[],
): Promise<number> {
  const git = gitIn(root, environment);
  const values = new Set([
    ...earlier,
    ...lines(await git('reflog', 'show', '--format=%H', tracking, '--')),
  ]);
  const local = new Set(lines(await git('rev-list', head, '--not', upstream)));
  const dropped = [...values.intersection(local)];
  if (dropped.length === 0) return 0;
  return Number(
    (
      await gitIn(root, environment, `${dropped.join('\n')}\n^${upstream}\n`)(
        'rev-list',
        '--count',
        '--stdin',
      )
    ).trim(),
  );
}

// The number of commits of `head` that the remote branch lacks and that are
// rewritten twins of a commit of the remote branch that `head` lacks: the
// same patch (`git patch-id --stable`), the same author date, the same
// committer date and the same message, as a rewrite of the author address
// (filter-repo, filter-branch) keeps them. Two checkouts that make the same
// change by themselves give two author dates, and two cherry-picks of one
// commit give two committer dates, so their commits are not twins.
// `droppedCommits` finds a rewrite first; this finds a rewrite that keeps each
// patch and that the reflog never saw, as when the old commits reached the
// remote by another remote, or the reflog expired.
async function rewrittenTwins(
  root: string,
  environment: NodeJS.ProcessEnv,
  head: string,
  upstream: string,
): Promise<number> {
  const git = gitIn(root, environment);
  const local = new Set(lines(await git('rev-list', head, '--not', upstream)));
  // `--cherry-mark` marks a patch-equivalent commit `=` on both sides.
  const equivalent = lines(
    await git(
      'rev-list',
      '--left-right',
      '--cherry-mark',
      `${head}...${upstream}`,
    ),
  )
    .filter((line) => line.startsWith('='))
    .map((line) => line.slice(1));
  if (equivalent.length === 0) return 0;
  const log = (...args: string[]) =>
    gitIn(root, environment, `${equivalent.join('\n')}\n`)(
      'log',
      '--no-walk=unsorted',
      '--stdin',
      ...args,
    );
  // `<patch id> SP <commit>`
  const patchIds = new Map(
    lines(
      await gitIn(
        root,
        environment,
        await log('-p', '--format=commit %H'),
      )('patch-id', '--stable'),
    ).map((line) => {
      const [id = '', sha = ''] = line.split(' ');
      return [sha, id];
    }),
  );
  // `<commit> LF <author date> LF <committer date> LF <message>`, one record
  // per commit.
  const keys = new Map<string, string>();
  for (const record of (
    await log('-z', '--date=raw', '--format=%H%n%ad%n%cd%n%B')
  ).split('\0')) {
    if (record === '') continue;
    const [sha = '', authored = '', committed = '', ...message] =
      record.split('\n');
    keys.set(
      sha,
      [patchIds.get(sha) ?? sha, authored, committed, ...message].join('\n'),
    );
  }
  const remote = new Set(
    equivalent.filter((sha) => !local.has(sha)).map((sha) => keys.get(sha)),
  );
  return equivalent.filter((sha) => local.has(sha) && remote.has(keys.get(sha)))
    .length;
}

// The lines of the output of a git command, without empty ones.
function lines(output: string): string[] {
  return output.split('\n').filter((line) => line !== '');
}

// Runs a git command whose exit code 1 answers no, such as `git merge-base
// --is-ancestor`. Any other end than 0 or 1 throws an ExitError.
async function yesOrNo(
  root: string,
  environment: NodeJS.ProcessEnv,
  args: readonly string[],
): Promise<{ readonly yes: boolean; readonly stdout: string }> {
  const run = await new Command('git', args, {
    env: environment,
    clock: globalThis,
    cwd: root,
  }).run();
  if (run.exitCode !== 0 && run.exitCode !== 1) throw new ExitError('git', run);
  return { yes: run.exitCode === 0, stdout: run.stdout };
}

// The URL as git pull names it in a merge message: without the user info,
// the trailing slashes and `.git` (store_updated_refs in builtin/fetch.c).
// The user info goes as transport_anonymize_url in transport.c drops it: a
// local path keeps its `@`; a URL with a scheme drops what comes before the
// first `@` when no slash after the scheme comes before it; an scp-like
// `user@host:path` drops `user@`.
function mergeSource(url: string): string {
  const colon = url.indexOf(':');
  const slash = url.indexOf('/');
  const at = url.indexOf('@');
  const local = colon === -1 || (slash !== -1 && slash < colon);
  let anonymous = url;
  if (!local && at !== -1) {
    const after = url.slice(at + 1);
    const scheme = url.indexOf('://');
    if (scheme === -1) {
      if (after.includes(':')) anonymous = after;
    } else if (/^[a-z0-9+.-]*$/i.test(url.slice(0, scheme))) {
      const pathSlash = url.indexOf('/', scheme + 3);
      if (pathSlash === -1 || pathSlash > at)
        anonymous = url.slice(0, scheme + 3) + after;
    }
  }
  const bare = anonymous.replace(/\/+$/, '');
  return bare.length > 5 && bare.endsWith('.git') ? bare.slice(0, -4) : bare;
}

// What `advance` did. Only `advanced` wrote to the repo.
type Advance =
  | { readonly kind: 'moved'; readonly reason: string }
  // Another git command held the lock of the index the whole time.
  | { readonly kind: 'busy' }
  | {
      readonly kind: 'advanced';
      readonly placed: readonly string[];
      readonly notices: readonly string[];
    };

// Settles the index before the branch moves, under the lock protocol of git:
// it takes the lock of the index, gives the copy of the index in the lock the
// new entry of each changed path whose entry is still the old object, and
// moves `branch` to `commit` only when it still names its old commit (`git
// update-ref` compares and swaps). Then the lock goes over the index, so the
// branch and the index move together, and no other git command can stage a
// path between the compare and the write. When the branch moved, the lock is
// deleted and nothing is written; when another command holds the lock, the
// branch does not move. Last, the working-tree copy of each placement gets its
// new content when it is still the old copy: other sessions can edit it while
// the hook runs. `copies` were read before the branch moved, so nothing hashes
// a file after it.
async function advance(
  git: RunGit,
  root: string,
  environment: NodeJS.ProcessEnv,
  {
    branch,
    commit,
    message,
    changed,
    copies,
    placements,
  }: {
    readonly branch: Branch;
    readonly commit: string;
    readonly message: string;
    readonly changed: readonly Changed[];
    readonly copies: WorkingCopies;
    readonly placements: readonly Placement[];
  },
): Promise<Advance> {
  await using lock = await new GitIndex(root, environment).lock();
  if (lock === undefined) return { kind: 'busy' };
  const staged = await stage(root, lock.environment, changed);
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
  await lock.commit();
  const { placed, left } = await copies.place(placements);
  return {
    kind: 'advanced',
    placed,
    notices: [
      ...staged,
      ...left.map(
        (path) =>
          `left the working-tree copy of ${path}: it has edits that are not committed`,
      ),
    ],
  };
}

// A path that the commit changed: its old object, or undefined when the
// commit added it, and its new entry for `git update-index --index-info`.
interface Changed {
  readonly path: string;
  readonly before: string | undefined;
  readonly line: string;
}

// The index that git uses in the repo at `root` with `environment`, which can
// name another one in GIT_INDEX_FILE.
class GitIndex {
  readonly #root: string;
  readonly #environment: NodeJS.ProcessEnv;

  constructor(root: string, environment: NodeJS.ProcessEnv) {
    this.#root = root;
    this.#environment = environment;
  }

  // Takes the lock of the index as git takes it: `index.lock` beside the index
  // (`git rev-parse --git-path index`), created only when no other git command
  // holds it. Another git command holds the lock for the time of its command,
  // as the `git status` of an editor does, so the lock is tried 20 times,
  // 50 ms apart. Undefined when it is still held.
  async lock(): Promise<IndexLock | undefined> {
    const git = gitIn(this.#root, this.#environment);
    const index = resolve(
      this.#root,
      (await git('rev-parse', '--git-path', 'index')).trim(),
    );
    const path = `${index}.lock`;
    for (
      let attempt = 1;
      !(await createExclusive(path, '', { clock: globalThis }));
      attempt++
    ) {
      if (attempt === 20) return undefined;
      await delay(50, { clock: globalThis, signal: undefined });
    }
    await using taken = new AsyncDisposableStack();
    const lock = taken.use(
      new IndexLock({ index, path, environment: this.#environment }),
    );
    await lock.copyIndex(this.#root);
    taken.move();
    return lock;
  }
}

// The lock of the index, held, with a copy of the index in it. Git commands
// write into the copy through GIT_INDEX_FILE, and `commit` renames it over the
// index, as git commits a lock. A lock that is not committed is deleted when
// it is disposed.
class IndexLock implements AsyncDisposable {
  // The path of the lock, in GIT_INDEX_FILE.
  readonly environment: NodeJS.ProcessEnv;
  readonly #index: string;
  readonly #path: string;
  // Deletes the lock; `commit` takes the deletion off, since then another
  // command can hold a lock at the path.
  readonly #release = new AsyncDisposableStack();

  constructor({
    index,
    path,
    environment,
  }: {
    readonly index: string;
    readonly path: string;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    this.#index = index;
    this.#path = path;
    this.environment = { ...environment, GIT_INDEX_FILE: path };
    this.#release.defer(() => rm(this.#path, { force: true }));
  }

  // Writes the index into the lock.
  async copyIndex(root: string): Promise<void> {
    await using index = await open(this.#index, 'r').catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined;
      throw error;
    });
    // git reads a missing index as empty, but an empty file as a broken one.
    if (index === undefined) {
      await gitIn(root, this.environment)('read-tree', '--empty');
      return;
    }
    const stats = await index.stat();
    await writeFile(this.#path, await index.readFile());
    // git judges an entry as racily clean by the time of the index file that
    // it read, so the copy keeps the time of the index.
    await utimes(this.#path, stats.atime, stats.mtime);
  }

  async commit(): Promise<void> {
    await rename(this.#path, this.#index);
    this.#release.move();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.#release.disposeAsync();
  }
}

// Gives the index in GIT_INDEX_FILE of `environment` the new entry of each
// path whose index entry is still the old object, and names the others.
async function stage(
  root: string,
  environment: NodeJS.ProcessEnv,
  changed: readonly Changed[],
): Promise<readonly string[]> {
  const indexed = await indexEntries(gitIn(root, environment));
  const notices: string[] = [];
  const kept: Changed[] = [];
  for (const entry of changed)
    if (indexed.get(entry.path)?.object === entry.before) kept.push(entry);
    else
      notices.push(
        `left the index entry of ${entry.path}: another session staged a change to it`,
      );
  if (kept.length > 0)
    await gitIn(
      root,
      environment,
      `${kept.map(({ line }) => line).join('\n')}\n`,
    )('update-index', '--index-info');
  return notices;
}

// Reads the index entry and the working-tree copy of each path, and names
// the paths that differ from `old`, the tree of a commit. A path that `old`
// does not have differs when a file is there. The working-tree copy of a
// gitlink is not read.
async function changedFrom(
  git: RunGit,
  root: string,
  environment: NodeJS.ProcessEnv,
  old: ReadonlyMap<string, Entry>,
  paths: readonly string[],
  gitlinks: ReadonlySet<string> = new Set(),
): Promise<{ readonly uncommitted: string[]; readonly copies: WorkingCopies }> {
  const indexed = await indexEntries(git);
  const copies = await new WorkingTree(root, environment).copies(
    paths.filter((path) => !gitlinks.has(path)),
    old,
  );
  return {
    uncommitted: paths.filter(
      (path) =>
        indexed.get(path)?.object !== old.get(path)?.object ||
        (!gitlinks.has(path) && !copies.isOld(path)),
    ),
    copies,
  };
}

// A commit of the tree of `branch` with `lines` (`<mode> SP <object> TAB
// <path>`) in it, with the commit of `branch` as its parent. The tree is
// written from a private index, so the index of the repo does not change.
async function commitOf(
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
  // On standard input: the next steps of many releases can pass the size that Linux gives one argument.
  return (
    await gitIn(root, environment, `${message}\n`)(
      'commit-tree',
      tree,
      '-p',
      branch.sha,
      '-F',
      '-',
    )
  ).trim();
}
