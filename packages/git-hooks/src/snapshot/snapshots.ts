import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join, normalize, posix } from 'node:path';

import { Future, type WallClock, poll } from '@zukhruf/async';
import { FileLock, TemporaryFiles } from '@zukhruf/fs';

import { type RunGit, gitIn } from '../git.ts';
import { hasInstallDrift } from './drift.ts';
import { installFor, leaseInstall } from './installs.ts';
import { copyLinkedManifests } from './linked-manifests.ts';
import { linkPackages } from './packages.ts';
import { workspaceFolders } from './workspaces.ts';

export class MissingLockfileError extends Error {
  constructor(commit: string) {
    super(`${commit} has no package-lock.json`);
    this.name = 'MissingLockfileError';
  }
}

// One clone of the repo, checked out at a commit, in a temporary folder.
export interface SnapshotClone {
  readonly folder: string;
  // The tool environment, with NX_DAEMON=false and the nx cache of the hook.
  readonly environment: NodeJS.ProcessEnv;
  readonly nxCacheDirectory: string;
}

// A clone that no other caller shares. `relink` gives it the packages of its
// lockfiles as they are now, after a work changed one.
export interface PrivateSnapshotClone extends SnapshotClone, AsyncDisposable {
  readonly relink: () => Promise<void>;
}

// A clone, and what its disposal frees: the folder, and the lease on the
// install that its node_modules links to.
interface Opened {
  readonly clone: Future<SnapshotClone>;
  packages: Future<void> | undefined;
  readonly resources: AsyncDisposableStack;
}

// How a hook uses snapshots. The pre-push hook builds: one build runs in a
// repo at a time, a push with many heads keeps one clone at a time, and its
// nx cache holds the run summary that Build reads. A pre-commit or commit-msg
// step only reads, so commits run at the same time as a push, with an nx cache
// of their own.
export type HookKind = 'pre-commit' | 'commit-msg' | 'pre-push';

export interface SnapshotsOptions {
  readonly hook: HookKind;
  // The top of the working tree: the folder where git runs the hook.
  readonly root: string;
  // git on the repo, with the hook environment.
  readonly git: RunGit;
  // The hook environment without the git variables of the repo.
  readonly toolEnvironment: NodeJS.ProcessEnv;
  // Prints a line of progress, such as an install or a wait for a lock.
  readonly notice: (message: string) => void;
  // The clock of the waits for a lock and of the time of each install:
  // `globalThis` in a hook.
  readonly clock: WallClock;
}

// The folder `git-hooks` in the common git folder of the repo, where both
// hooks keep the installs, the locks and the nx caches. Linked worktrees use
// the same one.
export async function stateFolder(git: RunGit): Promise<string> {
  const state = join(
    (
      await git('rev-parse', '--path-format=absolute', '--git-common-dir')
    ).trim(),
    'git-hooks',
  );
  await mkdir(state, { recursive: true });
  return state;
}

// The snapshots of one run of a hook: one clone of the repo for each commit,
// made at the first ask. The clone shares the objects of the repo
// (`git clone --shared`), so git copies none, and git commands in it see a
// clean checkout of the commit. A later ask for packages links a node_modules
// into the same clone. Disposing deletes each clone and lets each lock go.
export class Snapshots implements AsyncDisposable {
  readonly toolEnvironment: NodeJS.ProcessEnv;
  readonly #hook: HookKind;
  readonly #root: string;
  readonly #git: RunGit;
  readonly #notice: (message: string) => void;
  readonly #clock: WallClock;
  readonly #stack = new AsyncDisposableStack();
  readonly #opened = new Map<string, Opened>();
  // The build lock, taken at the first open of a pre-push snapshot.
  readonly #holdBuildLock = memoized(() => this.#acquireBuildLock());

  constructor({
    hook,
    root,
    git,
    toolEnvironment,
    notice,
    clock,
  }: SnapshotsOptions) {
    this.toolEnvironment = toolEnvironment;
    this.#hook = hook;
    this.#root = root;
    this.#git = git;
    this.#notice = notice;
    this.#clock = clock;
  }

  // The clone of `commit`, with a node_modules when `packages` is true.
  // `name` names the commit in a notice or an error.
  async open(
    commit: string,
    name: string,
    packages: boolean,
  ): Promise<SnapshotClone> {
    if (this.#hook === 'pre-push') {
      await this.#holdBuildLock();
      await this.#evictOtherThan(commit);
    }
    const opened = this.#opened.get(commit) ?? this.#start(commit);
    const clone = await opened.clone.wait();
    if (packages) {
      opened.packages ??= Future.run(() =>
        this.#link(clone, name, opened.resources),
      );
      await opened.packages.wait();
    }
    return clone;
  }

  // A clone of `commit` with packages that no other caller shares: a step
  // that writes files writes them there, so the steps that read the shared
  // snapshot never see them. npm rewrites a lockfile there as in the repo,
  // with the manifest of each folder beside the repo that a lockfile links
  // (`copyLinkedManifests`). Disposing it deletes the clone.
  async openPrivate(
    commit: string,
    name: string,
  ): Promise<PrivateSnapshotClone> {
    const resources = new AsyncDisposableStack();
    try {
      const clone = await this.#clone(commit, resources);
      await this.#link(clone, name, resources);
      await copyLinkedManifests(this.#root, clone.folder, [
        '',
        ...(await nestedProjects(clone)),
      ]);
      return {
        ...clone,
        relink: async () => {
          await unlinkPackages(clone);
          await this.#link(clone, name, resources);
        },
        [Symbol.asyncDispose]: () => resources.disposeAsync(),
      };
    } catch (error) {
      await resources.disposeAsync();
      throw error;
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    for (const opened of this.#opened.values())
      await opened.resources.disposeAsync();
    this.#opened.clear();
    await this.#stack.disposeAsync();
  }

  #start(commit: string): Opened {
    const resources = new AsyncDisposableStack();
    const opened: Opened = {
      clone: Future.run(() => this.#clone(commit, resources)),
      packages: undefined,
      resources,
    };
    this.#opened.set(commit, opened);
    return opened;
  }

  // A push with many heads builds one head after another: the clone of an
  // earlier head goes before the next one is made, as one build at a time
  // used one folder at a time.
  async #evictOtherThan(commit: string): Promise<void> {
    for (const [other, opened] of this.#opened)
      if (other !== commit) {
        this.#opened.delete(other);
        await opened.resources.disposeAsync();
      }
  }

  async #acquireBuildLock(): Promise<void> {
    const lock = await acquire(
      join(await stateFolder(this.#git), 'build.lock'),
      () => this.#notice('waiting for another pre-push build in this repo'),
      this.#clock,
    );
    this.#stack.use(lock);
  }

  async #clone(
    commit: string,
    resources: AsyncDisposableStack,
  ): Promise<SnapshotClone> {
    const cache = join(
      await stateFolder(this.#git),
      this.#hook === 'pre-push' ? 'nx' : 'nx-pre-commit',
    );
    const temporary = resources.use(
      await new TemporaryFiles().directory('git-hooks-snapshot-'),
    );
    const folder = join(temporary.path, 'tree');
    // The global or system git config of the user can name a core.hooksPath
    // whose hooks, such as reference-transaction and post-checkout, would run
    // in every snapshot. An empty folder of hooks runs none, on each platform:
    // an empty value names the root folder, and on Windows /dev/null is an
    // ordinary path.
    const noHooks = join(temporary.path, 'no-hooks');
    await mkdir(noHooks);
    const withoutHooks = ['-c', `core.hooksPath=${noHooks}`];
    await gitIn(temporary.path, this.toolEnvironment)(
      ...withoutHooks,
      'clone',
      '--shared',
      '--no-checkout',
      '--quiet',
      this.#root,
      folder,
    );
    await gitIn(folder, this.toolEnvironment)(
      ...withoutHooks,
      'checkout',
      '--detach',
      '--quiet',
      commit,
    );
    return {
      folder,
      nxCacheDirectory: cache,
      environment: {
        ...this.toolEnvironment,
        NX_DAEMON: 'false',
        NX_CACHE_DIRECTORY: cache,
        NX_WORKSPACE_DATA_DIRECTORY: join(cache, 'workspace-data'),
      },
    };
  }

  // Uses the packages that the repo installed when they match the lockfile
  // of the commit, and else an install of that lockfile in the state folder.
  // Each other lockfile of the commit, of a project that is not a workspace,
  // gets its packages in the same way, so its project loads what its own
  // install loads.
  async #link(
    clone: SnapshotClone,
    name: string,
    resources: AsyncDisposableStack,
  ): Promise<void> {
    if (!existsSync(join(clone.folder, 'package-lock.json')))
      throw new MissingLockfileError(name);
    await this.#linkProject(clone, '', name, resources);
    for (const project of await nestedProjects(clone))
      await this.#linkProject(clone, project, name, resources);
  }

  // The packages of the project in `project`, a folder of the clone: the
  // ones that the repo installed in the same folder, or an install of its
  // lockfile. The install, its prune and the lease on it happen under one
  // lock, so a hook never deletes an install that a snapshot of another hook
  // links to.
  async #linkProject(
    clone: SnapshotClone,
    project: string,
    name: string,
    resources: AsyncDisposableStack,
  ): Promise<void> {
    const snapshot = join(clone.folder, project);
    const lockfile = posix.join(project, 'package-lock.json');
    if (
      !(await hasInstallDrift(
        join(clone.folder, lockfile),
        join(this.#root, project, 'node_modules/.package-lock.json'),
      ))
    )
      return linkPackages(join(this.#root, project), snapshot);
    const state = await stateFolder(this.#git);
    let installed: string;
    {
      using _ = await acquire(
        join(state, 'installs.lock'),
        () => this.#notice(`${name}: waiting for an install of another hook`),
        this.#clock,
      );
      installed = await installFor(
        state,
        project,
        snapshot,
        this.toolEnvironment,
        () =>
          this.#notice(
            `${name}: the installed packages differ from ${lockfile}; installing it with npm ci (first time for this lockfile)`,
          ),
        this.#clock,
      );
      resources.use(await leaseInstall(installed, this.#clock));
    }
    await linkPackages(installed, snapshot);
  }
}

// The folders of the projects with a lockfile of their own: each folder of
// the commit, other than the root, whose package-lock.json git tracks, that
// has a package.json, and that is neither a workspace of the root nor in
// node_modules. Paths are relative to the clone, with `/`, as git gives them.
export async function nestedProjects(clone: SnapshotClone): Promise<string[]> {
  const workspaces = new Set(
    (await workspaceFolders(clone.folder)).map(normalize),
  );
  const tracked = await gitIn(clone.folder, clone.environment)(
    'ls-files',
    '-z',
    '--',
    '*/package-lock.json',
  );
  return tracked
    .split('\0')
    .filter((path) => path !== '')
    .map((path) => posix.dirname(path))
    .filter(
      (project) =>
        !project.split('/').includes('node_modules') &&
        !workspaces.has(normalize(project)) &&
        existsSync(join(clone.folder, project, 'package.json')),
    );
}

// Deletes each node_modules folder that `#link` made in the clone: the one of
// each project with a lockfile, and the one of each of its workspaces. The
// links in them go, not what they point to.
async function unlinkPackages(clone: SnapshotClone): Promise<void> {
  for (const project of ['', ...(await nestedProjects(clone))]) {
    const folder = join(clone.folder, project);
    for (const workspace of ['', ...(await workspaceFolders(folder))])
      await rm(join(folder, workspace, 'node_modules'), {
        recursive: true,
        force: true,
      });
  }
}

// Takes the lock on the file at `path`, and waits while another process
// holds it.
export async function acquire(
  path: string,
  waiting: () => void,
  clock: WallClock,
): Promise<FileLock> {
  const lock = FileLock.open(path);
  if (!lock.tryLock()) {
    waiting();
    await poll(async () => (lock.tryLock() ? true : undefined), {
      interval: 200,
      clock,
      signal: undefined,
    });
  }
  return lock;
}

// `work`, run at the first call; each later call waits for the same outcome.
function memoized<T>(work: () => Promise<T>): () => Promise<T> {
  let outcome: Future<T> | undefined;
  return () => (outcome ??= Future.run(work)).wait();
}
