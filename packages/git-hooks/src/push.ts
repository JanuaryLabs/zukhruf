import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';

import { Command, ExitError } from '@zukhruf/process';

import {
  type Branch,
  type BranchCommit,
  type UpstreamMerge,
  commitToBranch,
  mergeUpstream,
} from './branch-commit.ts';
import { type RunGit, gitIn } from './git.ts';
import { npmLatest } from './npm/npm-latest.ts';
import { type RefUpdate, readRefUpdates } from './ref-update.ts';
import {
  PackagedSnapshot,
  type PrivateSnapshot,
  Snapshot,
} from './snapshot/snapshot.ts';
import { type Snapshots, nestedProjects } from './snapshot/snapshots.ts';
import { type DiffEntry, Tree, changesBetween } from './tree.ts';

export interface PushOptions {
  // The top of the working tree: the folder where git runs the hook.
  readonly root: string;
  // The hook environment, for the git commands on the repo.
  readonly environment: NodeJS.ProcessEnv;
  // The snapshots of the hook, which the runner deletes at the end.
  readonly snapshots: Snapshots;
  // The name and the URL of the remote: the arguments of the hook.
  readonly remote: { readonly name: string; readonly url: string };
  // The standard input of the hook: one line for each ref update.
  readonly input: string;
}

// What `git push` is about to send: the remote and the ref updates. A step
// judges the pushed commits in snapshots, never the working tree, because
// other sessions can edit the working tree while the hook runs.
export class Push {
  readonly remote: { readonly name: string; readonly url: string };
  readonly updates: readonly RefUpdate[];
  readonly #root: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #git: RunGit;
  readonly #snapshots: Snapshots;

  private constructor(
    { root, environment, snapshots, remote }: PushOptions,
    git: RunGit,
    updates: readonly RefUpdate[],
  ) {
    this.remote = remote;
    this.updates = updates;
    this.#root = root;
    this.#environment = environment;
    this.#git = git;
    this.#snapshots = snapshots;
  }

  static async read(options: PushOptions): Promise<Push> {
    const git = gitIn(options.root, options.environment);
    return new Push(
      options,
      git,
      await readRefUpdates(git, options.remote.name, options.input),
    );
  }

  // The tree of one commit.
  async tree(sha: string): Promise<Tree> {
    return Tree.list(
      (await this.#git('rev-parse', '--verify', `${sha}^{tree}`)).trim(),
      this.#git,
    );
  }

  // The diff entries of a create or an update: from the tree of its base to
  // the tree of its head, or from the empty tree when there is no base.
  changes(
    update: Extract<RefUpdate, { kind: 'create' | 'update' }>,
  ): Promise<readonly DiffEntry[]> {
    return changesBetween(this.#git, update.base, update.head);
  }

  // The snapshot of one pushed commit. The first snapshot of a push takes the
  // build lock of the repo, so one pre-push build runs at a time; a push with
  // many heads keeps the clone of one head at a time. With packages, it also
  // has a node_modules from the commit's own lockfile.
  snapshot(
    sha: string,
    options?: { readonly packages?: false },
  ): Promise<Snapshot>;
  snapshot(
    sha: string,
    options: { readonly packages: true },
  ): Promise<PackagedSnapshot>;
  async snapshot(
    sha: string,
    { packages = false }: { readonly packages?: boolean } = {},
  ): Promise<Snapshot> {
    const clone = await this.#snapshots.open(sha, sha.slice(0, 7), packages);
    return packages ? new PackagedSnapshot(clone) : new Snapshot(clone);
  }

  // The branch that HEAD is on, and its commit, or undefined when HEAD names
  // no branch (a detached HEAD) or no commit.
  async checkedOut(): Promise<Branch | undefined> {
    try {
      return {
        ref: (await this.#git('symbolic-ref', '--quiet', 'HEAD')).trim(),
        sha: (
          await this.#git('rev-parse', '--verify', '--quiet', 'HEAD')
        ).trim(),
      };
    } catch (error) {
      // With --quiet, both exit with 1 and say nothing.
      if (error instanceof ExitError && error.end.exitCode === 1)
        return undefined;
      throw error;
    }
  }

  // The folders of one commit that hold a package-lock.json that npm installs
  // on its own: `.` for the root, then each project with a lockfile of its
  // own, as the snapshot with packages installs them.
  async lockfileFolders(sha: string): Promise<readonly string[]> {
    const clone = await this.#snapshots.open(sha, sha.slice(0, 7), false);
    return [
      ...(existsSync(join(clone.folder, 'package-lock.json')) ? ['.'] : []),
      ...(await nestedProjects(clone)),
    ];
  }

  // Runs `work` in a private snapshot of the commit of `branch`, then the
  // repo's pre-commit hook there on what it changed, and commits the paths
  // that both changed there as a commit of their own on the branch, without
  // the index or the working tree. See `commitToBranch`.
  commitToBranch(
    branch: Branch,
    options: {
      readonly paths: readonly string[];
      readonly message: string;
      readonly work: (snapshot: PrivateSnapshot) => Promise<void>;
    },
  ): Promise<BranchCommit> {
    return commitToBranch({
      root: this.#root,
      environment: this.#environment,
      snapshots: this.#snapshots,
      branch,
      ...options,
    });
  }

  // Whether git sends `update` only because the push is forced: the remote
  // commit is in the repo and is not an ancestor of the local commit. git
  // leaves such a line out of a push that is not forced
  // (`pre_push_hook_feed_stdin` in transport.c), so it is the owner's own
  // rewrite. A remote commit that the repo lacks has another base
  // (`readRefUpdates`), and git refuses that push as `fetch first`.
  async forced(update: RefUpdate): Promise<boolean> {
    if (update.kind !== 'update' || update.base !== update.remoteSha)
      return false;
    try {
      await this.#git(
        'merge-base',
        '--is-ancestor',
        update.remoteSha,
        update.localSha,
      );
      return false;
    } catch (error) {
      if (error instanceof ExitError && error.end.exitCode === 1) return true;
      throw error;
    }
  }

  // The commits that `branch` has and its remote-tracking ref of the same
  // name on the remote of the push lacks, and the commits that the ref has
  // and `branch` lacks, as the ref last saw the remote; nothing is fetched.
  // Undefined when the repo has no such ref, as before the first fetch or
  // push of the branch. The name of the ref is a copy of the one of
  // `mergeUpstream` (ADR 0008; docs/copied-code.md).
  async distanceFromUpstream(
    branch: Branch,
  ): Promise<{ readonly ahead: number; readonly behind: number } | undefined> {
    const name = branch.ref.replace(/^refs\/heads\//, '');
    let upstream: string;
    try {
      upstream = (
        await this.#git(
          'rev-parse',
          '--verify',
          '--quiet',
          `refs/remotes/${this.remote.name}/${name}^{commit}`,
        )
      ).trim();
    } catch (error) {
      // With --quiet, it exits with 1 and says nothing.
      if (error instanceof ExitError && error.end.exitCode === 1)
        return undefined;
      throw error;
    }
    const [ahead = 0, behind = 0] = (
      await this.#git(
        'rev-list',
        '--left-right',
        '--count',
        `${branch.sha}...${upstream}`,
      )
    )
      .trim()
      .split(/\s+/)
      .map(Number);
    return { ahead, behind };
  }

  // Fetches the branch of the same name as `branch` on the remote of the
  // push, and merges it into `branch` as git pull does, without the index or
  // the working tree. See `mergeUpstream`.
  mergeUpstream(branch: Branch): Promise<UpstreamMerge> {
    return mergeUpstream({
      root: this.#root,
      environment: this.#environment,
      branch,
      remote: this.remote.name,
    });
  }

  // Installs the lockfile of each folder of the working tree, with the tool
  // environment, so the commands of the repo load its packages, and returns a
  // line of the step's message for each folder that npm could not install.
  // It runs npm@latest, never the npm on PATH: npm 11 does not apply the
  // patches of `patchedDependencies` (ADR 0009, #7743). `npm ci` deletes
  // node_modules before it fetches, so a failed fetch left a checkout whose
  // hook could not load (#8092). Instead `npm ci --dry-run` checks that the
  // lockfile holds each package.json, and `npm install --no-save` installs
  // it: npm rolls node_modules back when the install fails (`reify` of
  // @npmcli/arborist), and writes no package.json and no lockfile. Both
  // ignore the root's `.npm-extension`, as `npm ci` does.
  async installWorkingTree(
    folders: readonly string[],
  ): Promise<readonly string[]> {
    const failures: string[] = [];
    for (const folder of folders) {
      const npm = (args: readonly string[]) =>
        new Command(
          npmLatest.command,
          [...npmLatest.args, ...args, '--no-audit', '--no-fund'],
          {
            env: this.#snapshots.toolEnvironment,
            clock: globalThis,
            cwd: join(this.#root, folder),
          },
        ).run();
      const checked = await npm(['ci', '--dry-run', '--ignore-scripts']);
      const run =
        checked.exitCode === 0
          ? await npm([
              'install',
              '--no-save',
              '--ignore-extension',
              '--include=dev',
            ])
          : checked;
      if (run.exitCode !== 0)
        failures.push(
          `npm could not install ${posix.join(folder, 'package-lock.json')}, so node_modules keeps the packages it held before; when the cause below is fixed, run \`${[npmLatest.command, ...npmLatest.args, 'ci', '--include=dev'].join(' ')}\` in ${folder}:\n${run.stderr.trim()}`,
        );
    }
    return failures;
  }
}
