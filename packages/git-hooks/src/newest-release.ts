import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

import type { WallClock } from '@zukhruf/async';
import { ExitError } from '@zukhruf/process';

import { Lockfile, field } from './npm/lockfile.ts';
import type { Push } from './push.ts';
import type { PrivateSnapshot, Snapshot } from './snapshot/snapshot.ts';
import { workspaceFolders } from './snapshot/workspaces.ts';
import { type Outcome, Step } from './step.ts';

export interface NewestReleaseOptions {
  // The npm scopes whose packages move to their newest release in one move,
  // such as `['@zukhruf', '@eltjs']`. Scopes whose packages depend on each
  // other move together: a move of one alone can break on the old release of
  // the other (#9300).
  readonly scopes: readonly [string, ...string[]];
}

// An exact, `^` or `~` pin of one version: the rule of parsePin in
// packages/nx/src/migrations/pin.ts, as a regular expression
// (docs/copied-from-nx.md).
const PIN = /^(?<style>[\^~]?)(?<version>\d+\.\d+\.\d+(?:-[\w.]+)?)$/;

// The sections whose pins move. A peer range is the contract of a published
// package, so it stays.
const PINNED = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
] as const;

// The longest time that a release takes to reach npm. nx release publishes the
// packages of one release one after another, and a package that needs a macOS
// runner in a later job. Of 852 releases of @zukhruf until 2026-12-25, by the
// `time` of npm's documents, half took 5 minutes, 99 % took 21, and 2 took
// more than an hour. A package that lacks a release for longer is not part of
// it: its publish failed, or its scope releases it no more or on its own. So no
// state of the registry holds a bump back for longer than this.
const REACHING_MS = 60 * 60_000;

// Why a lockfile does not hold the release: npm failed, or npm took a version
// while the release was still reaching it.
type LockfileFailure =
  | { readonly kind: 'npm'; readonly stderr: string }
  | { readonly kind: 'partial'; readonly line: string };

// npm in `--package-lock-only` gave no lockfile of a whole release, so nothing
// is committed.
class LockfileUpdateError extends Error {
  readonly failure: LockfileFailure;

  constructor(message: string, failure: LockfileFailure) {
    super(message);
    this.name = 'LockfileUpdateError';
    this.failure = failure;
  }
}

// npm found no version of a package that the range asks for. Minutes after a
// release, the registry can serve the new version of one package before a
// package that it depends on (ETARGET, "No matching version found"), so the
// next push takes the release.
const NO_VERSION = /^npm error code (?:ETARGET|ENOVERSIONS)$/m;

// npm could not install a moved lockfile in the private snapshot, so nothing
// is committed and the working tree keeps its install.
class InstallError extends Error {
  readonly stderr: string;

  constructor(stderr: string, options: ErrorOptions) {
    super('npm ci of the moved lockfiles failed', options);
    this.name = 'InstallError';
    this.stderr = stderr;
  }

  // npm's CDN answered 404 for a tarball of a version that the packument
  // already lists: for some seconds after a publish it serves the packument
  // first. On 2026-12-13 littlebit got E404 for
  // @zukhruf/sqlite-open-0.8.493.tgz, served 30 s later (#8090), so the next
  // push takes the release.
  get stillReaching(): boolean {
    return /^npm error code E404$/m.test(this.stderr);
  }

  // The line that names the request that failed.
  get request(): string {
    return (
      /^npm error 404 Not Found - .+$/m.exec(this.stderr)?.[0] ??
      firstLine(this.stderr)
    );
  }

  // The optional dependency that npm dropped from the lockfile, and the line of
  // `npm ci` about it. npm drops one that it finds no version for and exits with
  // 0; `npm ci` then stops with EUSAGE and names it without a version.
  get dropped(): { readonly name: string; readonly line: string } | undefined {
    const groups =
      /^(?<line>npm error Missing: (?<name>(?:@[^@/\s]+\/)?[^@/\s]+)@ from lock file)$/m.exec(
        this.stderr,
      )?.groups;
    const name = groups?.['name'];
    const line = groups?.['line'];
    return name === undefined || line === undefined
      ? undefined
      : { name, line };
  }
}

// Installs each moved lockfile in the private snapshot, as the install of the
// working tree will after the commit, so that a lockfile that npm cannot
// install never reaches the branch, which CI and each checkout install.
// The install is the trial: a HEAD on each tarball would ask the CDN another
// question than the GET of npm (#8090). An install of the working tree that
// still fails keeps its node_modules (`Push.installWorkingTree`, #8092).
async function installMoved(bump: PrivateSnapshot): Promise<void> {
  try {
    await bump.relinkPackages();
  } catch (error) {
    if (
      Error.isError(error) &&
      error.cause instanceof ExitError &&
      /^npm error code /m.test(error.cause.stderr)
    )
      throw new InstallError(error.cause.stderr.trim(), { cause: error });
    throw error;
  }
}

// The package whose Nx migrations the bump runs when it moves it, in each
// folder with an nx.json (ADR 0007, decision 9).
const MIGRATING = '@zukhruf/nx';

// The line of npm that names a package that the registry does not serve yet:
// ETARGET for a version that the packument lacks, or the 404 of a tarball. npm
// 12.2.3 prints both (`lib/utils/error-message.js`), and nx 24.1.1 puts npm's
// stderr unchanged in its own error (`formatCommandFailure` in `migrate.js`)
// when the `npm install` that fetches the migrations of a package fails.
const UNSERVED =
  /^(?<line>npm error (?:notarget No matching version found for |404 Not Found - GET \S+?\/)(?<name>(?:@[^@/\s]+\/)?[^@/\s]+)(?:@|\/-\/\S+\.tgz).*?)\.?$/m;

// A run of `nx migrate` failed, so nothing is committed: a bump without the
// migrations would lose them for good, because nx runs only the migrations
// above the installed version. The push stops, unless a package of the
// scopes is still reaching npm: then the next push takes the release.
class MigrationError extends Error {
  readonly output: string;

  constructor(folder: string, output: string) {
    super(`nx migrate of ${MIGRATING} failed in ${folder}`);
    this.name = 'MigrationError';
    this.output = output;
  }

  // The package that npm could not get for nx, and npm's line about it.
  get unserved(): { readonly name: string; readonly line: string } | undefined {
    const groups = UNSERVED.exec(this.output)?.groups;
    const name = groups?.['name'];
    const line = groups?.['line'];
    return name === undefined || line === undefined
      ? undefined
      : { name, line };
  }
}

// Brings the branch that the push sends to the newest release of the
// packages of its scopes; a push that sends no commit counts as a push of
// HEAD's branch when that branch is level with its remote-tracking ref, so an
// up-to-date push takes a release too. When a lockfile of the pushed commit
// installs a package of a scope at a version other than the one of npm's
// `latest` dist-tag, the step moves each pin of each scope that is behind to
// that version in one move, updates each lockfile, commits the change on the
// branch as a commit of its own, and stops the push one time: git fixed the
// pushed commits before the hook ran, so the next push sends the new commit.
// Scopes whose packages depend on each other move in one step, since a move
// of one alone can fail on the old release of the other. A pin of a peer that
// a new release asks for above its version moves in the same commit, to the newest
// version in the peer range. Where the move takes @zukhruf/nx from A to B in a
// folder with an nx.json, the same commit holds what its Nx
// migrations of the versions in (A, B] wrote, and its body the next steps that
// they return, which the push prints too; a migration that throws stops the
// push. The repo's pre-commit hook runs on the move, as on any
// commit, so the same commit holds what its steps staged, such as the output
// of Sync and Codegen, and a hook that fails stops the push with its output.
// Apart from a migration or the hook, the step never stops a push for a reason
// outside the push: when npm cannot answer, when a file that the bump writes
// has changes that are not committed, or when the branch moves while the step
// runs, it skips. A lockfile that npm cannot install never reaches the branch: the
// private snapshot installs each moved lockfile before the commit. A release
// of the scopes that npm serves only in part skips the step too, also when
// `nx migrate` is what asks for the missing part (ADR 0007).
export class NewestRelease extends Step<Push> {
  readonly name = 'bump';
  readonly #scopes: NewestReleaseOptions['scopes'];

  constructor({ scopes }: NewestReleaseOptions) {
    super();
    this.#scopes = scopes;
  }

  #inScopes(name: string): boolean {
    return this.#scopes.some((scope) => name.startsWith(`${scope}/`));
  }

  // A phrase for each scope with a package in `packages`, in the order of the
  // scopes, with the versions of its packages.
  #byScope(
    packages: Iterable<readonly [name: string, version: string]>,
    phrase: (scope: string, versions: string) => string,
  ): string[] {
    const listed = [...packages];
    return this.#scopes.flatMap((scope) => {
      const versions = [
        ...new Set(
          listed
            .filter(([name]) => name.startsWith(`${scope}/`))
            .map(([, version]) => version),
        ),
      ];
      return versions.length === 0 ? [] : [phrase(scope, versions.join(', '))];
    });
  }

  async run(push: Push): Promise<Outcome> {
    const branch = await push.checkedOut();
    if (branch === undefined) return this.skip('skipped: HEAD is on no branch');
    const branchName = branch.ref.replace(/^refs\/heads\//, '');
    // git gives the hook no line for a ref that the remote has at the local
    // commit: an up-to-date `git push` gets an empty standard input (a probe
    // on 2026-12-15, git 2.54). So a push that sends no commit acts on HEAD's
    // branch when it is level with its remote-tracking ref, and the next push
    // sends the bump (ADR 0007, changed on 2026-12-15, #8381).
    if (push.updates.length === 0) {
      if (push.remote.name === push.remote.url)
        return this.skip(
          `skipped: the push sends no commit and names a URL, not a remote, so there is no remote-tracking ref of ${branchName}`,
        );
      const upstream = `${push.remote.name}/${branchName}`;
      const distance = await push.distanceFromUpstream(branch);
      if (distance === undefined)
        return this.skip(
          `skipped: the push sends no commit, and there is no ${upstream} to compare ${branchName} with`,
        );
      const commits = (count: number) =>
        `${count} ${count === 1 ? 'commit' : 'commits'}`;
      const sides: string[] = [];
      if (distance.ahead > 0) sides.push(`${commits(distance.ahead)} ahead of`);
      if (distance.behind > 0) sides.push(`${commits(distance.behind)} behind`);
      if (sides.length > 0)
        return this.skip(
          `skipped: the push sends no commit, and ${branchName} is ${sides.join(' and ')} ${upstream}`,
        );
    } else if (
      // git writes the local ref `HEAD` for `git push origin HEAD`,
      // `HEAD:main` and `@`: the branch that HEAD is on, as `MergeUpstream`
      // reads it. The remote ref is not checked: the bump is about the
      // lockfiles of HEAD's commit, whatever remote ref receives it.
      !push.updates.some(
        (update) =>
          update.kind !== 'delete' &&
          (update.localRef === branch.ref || update.localRef === 'HEAD') &&
          update.head === branch.sha,
      )
    )
      return this.skip(
        `skipped: the push does not send ${branchName} at HEAD (${branch.sha.slice(0, 7)})`,
      );
    const snapshot = await push.snapshot(branch.sha);
    const folders = await push.lockfileFolders(branch.sha);
    const locked = await this.#locked(snapshot.folder, folders);
    const names = [
      ...new Set(
        [...locked.values()].flatMap((versions) => [...versions.keys()]),
      ),
    ].sort();
    if (names.length === 0)
      return this.skip(
        `skipped: no lockfile installs a ${this.#scopes.join(' or ')} package`,
      );
    const viewed = await viewPackages(snapshot, names);
    if (viewed.kind === 'failed')
      return this.skip(`skipped: ${viewed.reason}; the push goes on`);
    const newest = new Map(
      [...viewed.packages].map(([name, { latest }]) => [name, latest]),
    );
    const isBehind = (name: string, found: ReadonlySet<string>) =>
      [...found].some((version) => version !== newest.get(name));
    const behind = folders.filter((folder) =>
      [...(locked.get(folder) ?? new Map<string, Set<string>>())].some(
        ([name, found]) => isBehind(name, found),
      ),
    );
    if (behind.length === 0)
      return this.pass(
        this.#byScope(
          newest,
          (scope, versions) => `${scope} packages are at ${versions}`,
        ).join(' and '),
      );
    // The newest version of each package that is behind, by folder.
    const releases = new Map(
      behind.map((folder) => [
        folder,
        new Map(
          [...(locked.get(folder) ?? new Map<string, Set<string>>())]
            .filter(([name, found]) => isBehind(name, found))
            .map(([name]) => [name, newest.get(name) ?? '']),
        ),
      ]),
    );
    const released = [...releases.values()].flatMap((moves) => [...moves]);
    const each = (verb: string) =>
      this.#byScope(
        released,
        (scope, versions) => `${scope} packages ${verb} ${versions}`,
      ).join(' and ');
    const reaching = this.#byScope(
      released,
      (scope, versions) => `${scope} ${versions}`,
    );
    const stillReaching = `${reaching.join(' and ')} ${reaching.length === 1 ? 'is' : 'are'} still reaching npm`;
    const missing = this.#missingFromRelease(viewed.packages);
    if (missing !== undefined)
      return this.skip(
        `skipped: ${stillReaching}: ${missing}; the next push takes it`,
      );
    const peers = await peerPins(snapshot, this.#scopes, releases);
    if (peers.kind === 'failed')
      return this.skip(`skipped: ${peers.reason}; the push goes on`);
    const stuck = peers.pins.filter((pin) => pin.kind === 'stuck');
    if (stuck.length > 0)
      return this.skip(
        [
          `skipped: ${each('are behind')}, but npm has no version for these peer pins, so nothing is committed; move them by hand:`,
          ...stuck.map(
            ({ path, name, version, asks }) =>
              `  ${path}: ${name} ${version}: ${asks}`,
          ),
        ].join('\n'),
      );
    const peerMoves = new Map<string, Map<string, string>>();
    for (const pin of peers.pins)
      if (pin.kind === 'moves')
        peerMoves.set(
          pin.path,
          (peerMoves.get(pin.path) ?? new Map<string, string>()).set(
            pin.name,
            pin.to,
          ),
        );
    const manifests = await movedPins(snapshot.folder, behind, (path, name) =>
      this.#inScopes(name) ? newest.get(name) : peerMoves.get(path)?.get(name),
    );
    const lockfiles = behind.map((folder) =>
      posix.join(folder, 'package-lock.json'),
    );
    const migrated: Migrated[] = [];
    let result;
    try {
      result = await push.commitToBranch(branch, {
        paths: [...lockfiles, ...manifests.keys()],
        work: async (bump) => {
          for (const [path, text] of manifests)
            await writeFile(join(bump.folder, path), text);
          // `install` takes the moved pins. `update` then moves each
          // package of the scopes that comes in through another package, such
          // as a third party, to the newest version that its range allows.
          for (const folder of behind) {
            await npmOnLockfile(bump, folder, ['install']);
            await npmOnLockfile(bump, folder, [
              'update',
              ...(locked.get(folder)?.keys() ?? []),
            ]);
            await this.#holdsRelease(bump, folder, viewed.packages);
          }
          migrated.push(...(await migrate(bump, snapshot.folder, behind)));
          await keptOutsideLinks(snapshot.folder, bump.folder, behind);
          await installMoved(bump);
          return [
            `chore(deps): ${each('move to')}`,
            ...nextStepsBody(migrated),
          ].join('\n\n');
        },
      });
    } catch (error) {
      if (error instanceof MigrationError) {
        const { unserved } = error;
        return unserved !== undefined && this.#inScopes(unserved.name)
          ? this.skip(
              `skipped: ${stillReaching}: ${unserved.line}; the next push takes it`,
            )
          : this.fail(`${error.message}:\n${error.output}`);
      }
      if (error instanceof InstallError) {
        const { dropped } = error;
        if (dropped !== undefined && this.#inScopes(dropped.name))
          return this.skip(
            `skipped: ${stillReaching}: ${dropped.line}; the next push takes it`,
          );
        return error.stillReaching
          ? this.skip(
              `skipped: ${stillReaching}: ${error.request}; the next push takes it`,
            )
          : this.fail(`${error.message}:\n${error.stderr}`);
      }
      if (error instanceof DroppedLinksError)
        return this.skip(
          [
            `skipped: ${each('are behind')}, but npm dropped these links to another checkout, so nothing is committed:`,
            ...error.links.map((line) => `  ${line}`),
          ].join('\n'),
        );
      if (!(error instanceof LockfileUpdateError)) throw error;
      const { failure } = error;
      if (failure.kind === 'partial')
        return this.skip(
          `skipped: ${stillReaching}: ${failure.line}; the next push takes it`,
        );
      return NO_VERSION.test(failure.stderr)
        ? this.skip(`skipped: ${stillReaching}; the next push takes it`)
        : this.fail(`${error.message}:\n${failure.stderr}`);
    }
    switch (result.kind) {
      case 'uncommitted':
        return this.skip(
          [
            `skipped: ${each('are behind')}, but these files have changes that are not committed:`,
            ...result.paths.map((path) => `  ${path}`),
          ].join('\n'),
        );
      case 'unchanged':
        return this.skip(
          `skipped: ${each('are behind')}, but no pin and no lockfile moved: a range of another package excludes the newest version`,
        );
      case 'refused':
        return this.fail(
          `the pre-commit hook of the repo failed on the move of ${this.#byScope(released, (scope, versions) => `${scope} to ${versions}`).join(' and ')}:\n${result.output}`,
        );
      case 'busy':
        return this.skip(
          `skipped: ${each('are behind')}, but another git command holds index.lock, so nothing is committed`,
        );
      case 'moved':
        return this.skip(
          `skipped: ${branchName} moved while the step ran, so nothing is committed: ${result.reason}`,
        );
      case 'committed': {
        const moved = lockfiles.filter((path) => result.paths.includes(path));
        const failedInstalls = await push.installWorkingTree(
          moved
            .filter((path) => result.placed.includes(path))
            .map((path) => posix.dirname(path)),
        );
        const count = `${moved.length} ${moved.length === 1 ? 'lockfile' : 'lockfiles'}`;
        return this.fail(
          [
            `${each('moved to')} in ${count} as ${result.sha.slice(0, 7)}; push again`,
            ...peers.pins.flatMap((pin) =>
              pin.kind === 'moves'
                ? [
                    `moved ${pin.name} in ${pin.path} from ${pin.version} to ${pin.to}: ${pin.asks}`,
                  ]
                : [],
            ),
            ...migrated.flatMap(({ folder, from, to, nextSteps }) => [
              `ran the ${MIGRATING} migrations after ${from} up to ${to} in ${folder}`,
              ...nextSteps.map((line) => `  ${line}`),
            ]),
            ...result.notices,
            ...failedInstalls,
          ].join('\n'),
        );
      }
    }
  }

  // The entries of a lockfile that a release can move: the packages of the
  // scopes from the registry. An alias pins a version by hand
  // (`npm:@zukhruf/y@1.0.0`), and a bundled copy is part of the tarball of
  // another package, so npm moves neither with the scope.
  async #entries(root: string, folder: string): Promise<readonly Entry[]> {
    const lockfile = Lockfile.parse(
      await readFile(join(root, folder, 'package-lock.json'), 'utf8'),
    );
    return [...lockfile.thirdParty()].flatMap(
      ([key, { folder: imported, name, version, fromRegistry, inBundle }]) =>
        this.#inScopes(name) &&
        fromRegistry &&
        !inBundle &&
        imported === name &&
        version !== undefined
          ? [{ key, name, version }]
          : [],
    );
  }

  // The versions of those entries of each lockfile: folder → name → versions.
  async #locked(
    root: string,
    folders: readonly string[],
  ): Promise<Map<string, Map<string, Set<string>>>> {
    const locked = new Map<string, Map<string, Set<string>>>();
    for (const folder of folders) {
      const installs = new Map<string, Set<string>>();
      for (const { name, version } of await this.#entries(root, folder))
        installs.set(name, (installs.get(name) ?? new Set()).add(version));
      locked.set(folder, installs);
    }
    return locked;
  }

  // Says which package of a scope a release has not reached yet: its latest is
  // behind the newest latest of the scope, and each release that it lacks is
  // younger than REACHING_MS. Undefined when npm serves the release of each scope
  // whole.
  #missingFromRelease(
    packages: ReadonlyMap<string, ViewedPackage>,
  ): string | undefined {
    for (const scope of this.#scopes) {
      const inScope = [...packages].filter(([name]) =>
        name.startsWith(`${scope}/`),
      );
      const release = inScope
        .map(([, { latest }]) => latest)
        .toSorted(compareVersions)
        .at(-1);
      if (release === undefined) continue;
      // When npm got the first package of each release.
      const releases = new Map<string, number>();
      for (const [, { published }] of inScope)
        for (const [version, time] of published)
          // A prerelease before the release was no release of the scope.
          if (version === release || !version.includes('-'))
            releases.set(
              version,
              Math.min(time, releases.get(version) ?? time),
            );
      for (const [name, { latest }] of inScope) {
        const lacks = [...releases].filter(
          ([version]) =>
            compareVersions(version, latest) > 0 &&
            compareVersions(version, release) <= 0,
        );
        if (
          lacks.length > 0 &&
          lacks.every(([, time]) => isRecent(time, globalThis))
        )
          return `npm's latest of ${name} is ${latest}, not yet ${release}`;
      }
    }
    return undefined;
  }

  // Throws LockfileUpdateError when the lockfile that npm wrote in `folder`
  // holds the release only in part. `viewed` is what npm said of the packages
  // before the move. npm asks the registry again while it resolves, so it can
  // take a version that npm did not serve then, or, from a server of npm's CDN
  // that lags, one that is older than the latest. A release can also bring in a
  // package of the scopes that `viewed` lacks.
  async #holdsRelease(
    bump: PrivateSnapshot,
    folder: string,
    viewed: ReadonlyMap<string, ViewedPackage>,
  ): Promise<void> {
    const path = posix.join(folder, 'package-lock.json');
    const partial = (line: string) =>
      new LockfileUpdateError(`${path} holds a part of the release`, {
        kind: 'partial',
        line,
      });
    const entries = await this.#entries(bump.folder, folder);
    const added = await viewPackages(bump, [
      ...new Set(
        entries.map(({ name }) => name).filter((name) => !viewed.has(name)),
      ),
    ]);
    if (added.kind === 'failed') throw partial(added.reason);
    const packages = new Map([...viewed, ...added.packages]);
    for (const { name, version } of entries)
      if (packages.get(name)?.versions.has(version) !== true)
        throw partial(
          `${path} gets ${name} ${version}, which npm did not serve before the move`,
        );
    const missing = this.#missingFromRelease(packages);
    if (missing !== undefined) throw partial(missing);
    const older = entries.flatMap(({ key, name, version }) => {
      const found = packages.get(name);
      return found !== undefined &&
        compareVersions(version, found.latest) < 0 &&
        isRecent(found.published.get(found.latest), globalThis)
        ? [{ key, name, version, latest: found.latest }]
        : [];
    });
    if (older.length === 0) return;
    const held = heldKeys(
      await npmOnLockfile(bump, folder, [
        'query',
        [...new Set(older.map(({ name }) => name))]
          .map((name) => `[name="${name}"]:outdated(out-of-range)`)
          .join(', '),
      ]),
      packages,
    );
    for (const { key, name, version, latest } of older)
      if (!held.has(key))
        throw partial(
          `${path} gets ${name} ${version}, but npm's latest was ${latest}`,
        );
  }
}

// A package of the scopes in a lockfile: its key, such as
// `node_modules/@zukhruf/x`, its name and its version.
interface Entry {
  readonly key: string;
  readonly name: string;
  readonly version: string;
}

function isRecent(time: number | undefined, clock: WallClock): boolean {
  return time !== undefined && clock.Date.now() - time < REACHING_MS;
}

// The keys of the lockfile entries that a range or an override holds below the
// latest version of their package: `npm query` with `:outdated(out-of-range)`
// names, for each package that asks for an entry, the newer versions that its
// range excludes.
function heldKeys(
  stdout: string,
  packages: ReadonlyMap<string, ViewedPackage>,
): ReadonlySet<string> {
  const entries: unknown = JSON.parse(stdout);
  const held = new Set<string>();
  for (const entry of list(entries)) {
    const name = field(entry, 'name');
    const location = field(entry, 'location');
    if (typeof name !== 'string' || typeof location !== 'string') continue;
    const outdated = field(field(entry, 'queryContext'), 'outdated');
    if (
      list(field(outdated, 'outOfRange')).some((ask) =>
        list(field(ask, 'versions')).includes(packages.get(name)?.latest),
      )
    )
      held.add(location);
  }
  return held;
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

// Runs npm with `--package-lock-only` in a folder of the snapshot, and gives
// its output.
async function npmOnLockfile(
  bump: PrivateSnapshot,
  folder: string,
  command: readonly string[],
): Promise<string> {
  const npm = await bump.run('npm', [
    ...command,
    '--package-lock-only',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--prefix',
    join(bump.folder, folder),
  ]);
  if (npm.status !== 0)
    throw new LockfileUpdateError(
      `npm ${command[0] ?? ''} --package-lock-only failed in ${folder}`,
      { kind: 'npm', stderr: npm.stderr.trim() },
    );
  return npm.stdout;
}

// A folder where the migrations of the versions in (from, to] ran.
interface Migrated {
  readonly folder: string;
  readonly from: string;
  readonly to: string;
  // The lines of what the migrations leave for a person to do.
  readonly nextSteps: readonly string[];
}

// The next steps in the output of `nx migrate --run-migrations`, which nx
// 24.1.1 only prints (`migrate.js`): one form for a person, and one for an AI
// agent (`migrate-output.js`), which nx detects by the environment, also with
// `--agentic=false`.
const NEXT_STEPS = [
  {
    block:
      /Some migrations have additional information, see below\.\r?\n(?<steps>.+)$/s,
    bullet: '- ',
  },
  {
    block:
      /(?:Relay|Then relay) these migration-emitted notes to the user:\r?\n(?<steps>.+)\n(?:Then|Finally,) summarize what was done across the run/s,
    bullet: '  - ',
  },
];

// The lines of the next steps that nx printed, without the empty ones: `- `
// before the first line of a step, and each other line of it below that text.
function printedNextSteps(stdout: string): readonly string[] {
  return NEXT_STEPS.flatMap(({ block, bullet }) =>
    (block.exec(stdout)?.groups?.['steps'] ?? '')
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) =>
        line.startsWith(bullet)
          ? `- ${line.slice(bullet.length)}`
          : `  ${line}`,
      ),
  );
}

// The paragraph of the commit message that holds the next steps of each
// folder, or none when no migration gave one. Each line below the heading is
// indented, so git reads none as a trailer.
function nextStepsBody(migrated: readonly Migrated[]): readonly string[] {
  const lines = migrated.flatMap(({ folder, nextSteps }) =>
    nextSteps.length === 0
      ? []
      : [`  ${folder}`, ...nextSteps.map((line) => `    ${line}`)],
  );
  if (lines.length === 0) return [];
  return [
    ['Next steps of the Nx migrations, by folder:', ...lines]
      .join('\n')
      // nx release reads `BREAKING CHANGE:` anywhere in a body as a major.
      .replaceAll('BREAKING CHANGE:', 'BREAKING CHANGE'),
  ];
}

// Runs the Nx migrations of @zukhruf/nx in each folder with an nx.json whose
// lockfile moved it, after the lockfiles moved: those of the versions above
// the one that the lockfile of `before` installs, up to the one that the
// moved lockfile installs, as nx's own two phases do. The first phase reads
// the migrations of the new version from the registry, writes the
// packageJsonUpdates of the range into package.json, which the lockfile then
// takes, and writes migrations.json only when the range holds a migration.
// Only then does the snapshot
// link the packages of the moved lockfiles, so the second phase loads the
// migrations of the new version. It installs nothing and commits nothing:
// the bump commits what the migrations wrote. Gives each folder where
// migrations ran.
async function migrate(
  bump: PrivateSnapshot,
  before: string,
  folders: readonly string[],
): Promise<readonly Migrated[]> {
  const ran: Migrated[] = [];
  let relinked = false;
  for (const folder of folders) {
    if (!existsSync(join(bump.folder, folder, 'nx.json'))) continue;
    const from = await lockedVersion(join(before, folder));
    const to = await lockedVersion(join(bump.folder, folder));
    if (from === undefined || to === undefined || from === to) continue;
    const nx = async (args: readonly string[]) => {
      const run = await bump.bin('nx', args, { project: folder });
      if (run.status !== 0)
        throw new MigrationError(folder, `${run.stdout}${run.stderr}`.trim());
      return run.stdout;
    };
    await nx([
      'migrate',
      `${MIGRATING}@${to}`,
      `--from=${MIGRATING}@${from}`,
      '--agentic=false',
    ]);
    // The first phase writes the packageJsonUpdates of the range into
    // package.json, such as a third-party pin that the release moves, so the
    // lockfile takes them before npm installs it. In deepagents on 2026-12-17,
    // 0.8.639's move of @sdk-it/hono left a lockfile that npm ci refused on
    // every push (#9149).
    await npmOnLockfile(bump, folder, ['install']);
    const plan = join(bump.folder, folder, 'migrations.json');
    if (!existsSync(plan)) continue;
    if (!relinked) await installMoved(bump);
    relinked = true;
    const stdout = await nx([
      'migrate',
      '--run-migrations=migrations.json',
      '--skip-install',
      '--create-commits=false',
      '--agentic=false',
    ]);
    await rm(plan);
    // A migration can change a package.json; nx installs nothing under
    // --skip-install, so the lockfile takes the change here.
    await npmOnLockfile(bump, folder, ['install']);
    ran.push({ folder, from, to, nextSteps: printedNextSteps(stdout) });
  }
  return ran;
}

// The version of @zukhruf/nx that the lockfile in `folder` installs at its
// root, or undefined when it installs none.
async function lockedVersion(folder: string): Promise<string | undefined> {
  return Lockfile.parse(
    await readFile(join(folder, 'package-lock.json'), 'utf8'),
  )
    .thirdParty()
    .get(`node_modules/${MIGRATING}`)?.version;
}

// What npm says of a package in one answer.
interface ViewedPackage {
  // The version of its `latest` dist-tag.
  readonly latest: string;
  readonly versions: ReadonlySet<string>;
  // When npm got each version, in ms since the epoch. A registry can leave the
  // `time` of its versions out; then no release counts as still reaching it.
  readonly published: ReadonlyMap<string, number>;
}

type ViewedPackages =
  | {
      readonly kind: 'found';
      readonly packages: ReadonlyMap<string, ViewedPackage>;
    }
  | { readonly kind: 'failed'; readonly reason: string };

// What npm says of each package, all at once, from the registry that the repo's
// .npmrc names. `npm view` always asks the registry, also when npm has an answer
// in its cache.
async function viewPackages(
  snapshot: Snapshot,
  names: readonly string[],
): Promise<ViewedPackages> {
  const views = await Promise.all(
    names.map(async (name) => ({
      name,
      view: await snapshot.run('npm', [
        'view',
        name,
        'dist-tags.latest',
        'versions',
        'time',
        '--json',
      ]),
    })),
  );
  const packages = new Map<string, ViewedPackage>();
  for (const { name, view } of views) {
    const answer = view.status === 0 ? viewedValue(view.stdout) : undefined;
    const latest = field(answer, 'dist-tags.latest');
    if (
      typeof latest !== 'string' ||
      PIN.exec(latest)?.groups?.['style'] !== ''
    )
      return {
        kind: 'failed',
        reason: `npm view ${name} dist-tags.latest failed: ${firstLine(view.stderr) || String(latest)}`,
      };
    const versions = new Set(
      [field(answer, 'versions')]
        .flat()
        .filter((version) => typeof version === 'string'),
    );
    const time = field(answer, 'time');
    packages.set(name, {
      latest,
      versions,
      published: new Map(
        [...versions].flatMap((version) => {
          const at = field(time, version);
          return typeof at === 'string'
            ? [[version, Date.parse(at)] as const]
            : [];
        }),
      ),
    });
  }
  return { kind: 'found', packages };
}

// The value that `npm view <one package> --json` printed: npm 12 prints an array
// of one, and nothing when the package has none of the fields.
function viewedValue(stdout: string): unknown {
  const text = stdout.trim();
  if (text === '') return undefined;
  const value: unknown = JSON.parse(text);
  return Array.isArray(value) ? value[0] : value;
}

// The path of each package.json of the folders and of their workspaces.
async function manifestPaths(
  root: string,
  folders: readonly string[],
): Promise<string[]> {
  const paths: string[] = [];
  for (const folder of folders)
    for (const project of [
      folder,
      ...(await workspaceFolders(join(root, folder))).map((workspace) =>
        posix.join(folder, workspace),
      ),
    ])
      paths.push(posix.join(project, 'package.json'));
  return paths;
}

interface Pin {
  readonly name: string;
  readonly version: string;
  // Writes the pin as `version` in its own style into the manifest.
  readonly move: (version: string) => void;
}

// Each exact, `^` or `~` pin of a manifest in the sections whose pins move.
// `file:`, `workspace:` and other non-version pins have no style and stay.
function* pinsOf(manifest: unknown): Generator<Pin> {
  for (const section of PINNED) {
    const pins: unknown =
      typeof manifest === 'object' && manifest !== null
        ? Reflect.get(manifest, section)
        : undefined;
    if (typeof pins !== 'object' || pins === null) continue;
    for (const [name, pin] of Object.entries(pins)) {
      const groups =
        typeof pin === 'string' ? PIN.exec(pin)?.groups : undefined;
      const style = groups?.['style'];
      const version = groups?.['version'];
      if (style === undefined || version === undefined) continue;
      yield {
        name,
        version,
        move: (next) => {
          Reflect.set(pins, name, `${style}${next}`);
        },
      };
    }
  }
}

// The new text of each package.json of the folders, and of their workspaces,
// whose pins move: each exact, `^` or `~` pin for which `next` gives a
// version moves to it, in its own style. Another spec, such as `file:` or a
// range, stays.
async function movedPins(
  root: string,
  folders: readonly string[],
  next: (path: string, name: string) => string | undefined,
): Promise<Map<string, string>> {
  const moved = new Map<string, string>();
  for (const path of await manifestPaths(root, folders)) {
    const text = await readFile(join(root, path), 'utf8');
    const manifest: unknown = JSON.parse(text);
    let changed = false;
    for (const pin of pinsOf(manifest)) {
      const version = next(path, pin.name);
      if (version === undefined || version === pin.version) continue;
      pin.move(version);
      changed = true;
    }
    if (changed) moved.set(path, serialized(text, manifest));
  }
  return moved;
}

// A pin of a package that the new release of a package of the scope asks for
// as a peer, at a version outside the peer range. npm cannot lock the release
// beside it (ERESOLVE), so the pin moves to the newest version in the range,
// not to npm's latest: the release asks for no other major. When npm has no
// version in the range, the pin is stuck, and a person moves it (#7710).
type PeerPin = {
  readonly path: string;
  readonly name: string;
  readonly version: string;
  // The releases that ask for the peer, and their ranges.
  readonly asks: string;
} & (
  { readonly kind: 'moves'; readonly to: string } | { readonly kind: 'stuck' }
);

type PeerPins =
  | { readonly kind: 'found'; readonly pins: readonly PeerPin[] }
  | { readonly kind: 'failed'; readonly reason: string };

// The pins of the folders and of their workspaces that the peer ranges of
// the new releases exclude: `releases` maps each folder to the packages of
// the scopes that move there and their new versions. npm reads the peer
// ranges and the versions in each range, in the snapshot, from the registry
// that the repo's .npmrc names. A peer of a scope moves with its scope, a
// peer that the repo does not pin is npm's to install, and a peer at any
// version excludes no pin.
async function peerPins(
  snapshot: Snapshot,
  scopes: readonly string[],
  releases: ReadonlyMap<string, ReadonlyMap<string, string>>,
): Promise<PeerPins> {
  const asked = [
    ...new Set(
      [...releases.values()].flatMap((released) =>
        [...released].map(([name, version]) => `${name}@${version}`),
      ),
    ),
  ];
  const views = await Promise.all(
    asked.map(async (release) => ({
      release,
      view: await snapshot.run('npm', [
        'view',
        release,
        'peerDependencies',
        '--json',
      ]),
    })),
  );
  const peersOf = new Map<string, ReadonlyMap<string, string>>();
  for (const { release, view } of views) {
    if (view.status !== 0)
      return {
        kind: 'failed',
        reason: `npm view ${release} peerDependencies failed: ${firstLine(view.stderr)}`,
      };
    peersOf.set(release, peerRanges(view.stdout));
  }
  const inRange = new Map<string, Promise<readonly string[]>>();
  const versionsIn = (name: string, range: string) => {
    const key = `${name}@${range}`;
    const cached = inRange.get(key);
    if (cached !== undefined) return cached;
    const versions = snapshot
      .run('npm', ['view', key, 'version', '--json'])
      .then((view) => (view.status === 0 ? viewedVersions(view.stdout) : []));
    inRange.set(key, versions);
    return versions;
  };
  const pins: PeerPin[] = [];
  for (const [folder, released] of releases) {
    const asks = new Map<string, { release: string; range: string }[]>();
    for (const [name, version] of released) {
      const release = `${name}@${version}`;
      for (const [peer, range] of peersOf.get(release) ?? [])
        if (
          // npm accepts every version for `*`, and reads an empty range as
          // `*` (`dep-valid.js` of @npmcli/arborist), but `npm view` lists
          // only the latest version for it, so each older pin would move.
          range !== '*' &&
          range !== '' &&
          !scopes.some((scope) => peer.startsWith(`${scope}/`))
        )
          asks.set(peer, [...(asks.get(peer) ?? []), { release, range }]);
    }
    if (asks.size === 0) continue;
    for (const path of await manifestPaths(snapshot.folder, [folder])) {
      const manifest: unknown = JSON.parse(
        await readFile(join(snapshot.folder, path), 'utf8'),
      );
      for (const { name, version } of pinsOf(manifest)) {
        const ranges = asks.get(name);
        if (ranges === undefined) continue;
        const lists = await Promise.all(
          ranges.map(({ range }) => versionsIn(name, range)),
        );
        const allowed = (lists[0] ?? []).filter((candidate) =>
          lists.every((list) => list.includes(candidate)),
        );
        if (allowed.includes(version)) continue;
        const pin = {
          path,
          name,
          version,
          asks: ranges
            .map(({ release, range }) => `${release} asks for ${range}`)
            .join(', '),
        };
        const to = allowed.toSorted(compareVersions).at(-1);
        pins.push(
          to === undefined
            ? { ...pin, kind: 'stuck' }
            : { ...pin, kind: 'moves', to },
        );
      }
    }
  }
  return { kind: 'found', pins };
}

// The peerDependencies that `npm view <name>@<version> peerDependencies
// --json` printed: nothing when the release has none.
function peerRanges(stdout: string): ReadonlyMap<string, string> {
  const peers = viewedValue(stdout);
  if (typeof peers !== 'object' || peers === null) return new Map();
  return new Map(
    Object.entries(peers).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

// The versions that `npm view <name>@<range> version --json` printed: one
// string for one version, else an array. Each is a version without a style.
function viewedVersions(stdout: string): readonly string[] {
  const text = stdout.trim();
  if (text === '') return [];
  const value: unknown = JSON.parse(text);
  return (Array.isArray(value) ? value : [value]).filter(
    (version): version is string =>
      typeof version === 'string' &&
      PIN.exec(version)?.groups?.['style'] === '',
  );
}

// Orders two versions as semver does: by major, minor and patch, then a
// release after its prereleases, then the prerelease identifiers.
function compareVersions(a: string, b: string): number {
  const parts = (version: string) => {
    const [core = '', prerelease] = version.split(/-(.*)/s);
    return { core: core.split('.').map(Number), prerelease };
  };
  const left = parts(a);
  const right = parts(b);
  for (const [index, number] of left.core.entries()) {
    const other = right.core[index] ?? 0;
    if (number !== other) return number - other;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === undefined) return 1;
  if (right.prerelease === undefined) return -1;
  return left.prerelease.localeCompare(right.prerelease, 'en', {
    numeric: true,
  });
}

// The manifest as JSON, with the indent and the last newline of `text`, as
// npm writes a package.json.
function serialized(text: string, manifest: unknown): string {
  const indent =
    /^\{\r?\n(?<indent>[ \t]+)/.exec(text)?.groups?.['indent'] ?? 2;
  const newline = text.endsWith('\n') ? '\n' : '';
  return `${JSON.stringify(manifest, null, indent)}${newline}`;
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line !== '') ?? ''
  );
}

// npm dropped a link to a folder outside the repo from a lockfile, so nothing
// is committed: npm drops the link of a folder that the private snapshot
// lacks (`copyLinkedManifests`). On 2026-12-03, before the snapshot had any,
// two bump commits in context-compiler (f0c2b80, 3c1f661) each dropped its 29
// @eltjs links to elt (ADR 0007).
class DroppedLinksError extends Error {
  readonly links: readonly string[];

  constructor(links: readonly string[]) {
    super('npm dropped links to another checkout');
    this.name = 'DroppedLinksError';
    this.links = links;
  }
}

// Throws DroppedLinksError when a lockfile of the folders in `after` lacks a
// link to a folder outside the repo that it has in `before`. A bump moves
// pins of the scope, never a link, so each one stays.
async function keptOutsideLinks(
  before: string,
  after: string,
  folders: readonly string[],
): Promise<void> {
  const dropped: string[] = [];
  for (const folder of folders) {
    const links = async (root: string) =>
      Lockfile.parse(
        await readFile(join(root, folder, 'package-lock.json'), 'utf8'),
      ).outsideLinks(folder);
    const kept = new Set(
      (await links(after)).map(({ name, target }) => `${name} → ${target}`),
    );
    for (const { name, target } of await links(before))
      if (!kept.has(`${name} → ${target}`))
        dropped.push(
          `${posix.join(folder, 'package-lock.json')}: ${name} → ${target}`,
        );
  }
  if (dropped.length > 0) throw new DroppedLinksError(dropped);
}
