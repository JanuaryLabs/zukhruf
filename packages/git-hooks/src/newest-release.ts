import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

import { Lockfile } from './npm/lockfile.ts';
import type { Push } from './push.ts';
import type { PrivateSnapshot, Snapshot } from './snapshot/snapshot.ts';
import { workspaceFolders } from './snapshot/workspaces.ts';
import { type Outcome, Step } from './step.ts';

interface NewestReleaseOptions {
  // The npm scope whose packages move to their newest release, such as
  // `@zukhruf`.
  readonly scope: string;
}

// An exact, `^` or `~` pin of one version. A copy of PIN in
// packages/nx/src/migrations/update-0-8-117/move-zukhruf-pins-in-project-manifests.ts
// (docs/copied-from-nx.md).
const PIN = /^(?<style>[\^~]?)(?<version>\d+\.\d+\.\d+(?:-[\w.]+)?)$/;

// The sections whose pins move. A peer range is the contract of a published
// package, so it stays.
const PINNED = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
] as const;

// The run of npm in `--package-lock-only` failed, so nothing is committed.
class LockfileUpdateError extends Error {
  readonly stderr: string;

  constructor(command: string, folder: string, stderr: string) {
    super(`npm ${command} --package-lock-only failed in ${folder}`);
    this.name = 'LockfileUpdateError';
    this.stderr = stderr;
  }

  // npm found no version of a package that the range asks for. Minutes after
  // a release, the registry can serve the new version of one package before
  // a package that it depends on (ETARGET, "No matching version found"), so
  // the next push takes the release.
  get stillReaching(): boolean {
    return /^npm error code (ETARGET|ENOVERSIONS)$/m.test(this.stderr);
  }
}

// The package whose Nx migrations the bump runs when it moves it, in each
// folder with an nx.json (ADR 0007, decision 9).
const MIGRATING = '@zukhruf/nx';

// A run of `nx migrate` failed, so nothing is committed and the push stops:
// a bump without the migrations would lose them for good, because nx runs
// only the migrations above the installed version.
class MigrationError extends Error {
  readonly output: string;

  constructor(folder: string, output: string) {
    super(`nx migrate of ${MIGRATING} failed in ${folder}`);
    this.name = 'MigrationError';
    this.output = output;
  }
}

// Brings the branch that the push sends to the newest release of the
// packages of one scope. When a lockfile of the pushed commit installs a
// package of the scope at a version other than the one of npm's `latest`
// dist-tag, the step moves each pin of the scope to that version, updates
// each lockfile, commits the change on the branch as a commit of its own, and
// stops the push one time: git fixed the pushed commits before the hook ran,
// so the next push sends the new commit. Where the move takes @zukhruf/nx
// from A to B in a folder with an nx.json, the same commit holds what its Nx
// migrations of the versions in (A, B] wrote, and a migration that throws
// stops the push. Else the step never stops a push for a reason outside the
// push: when npm cannot answer, when a file that the bump writes has changes
// that are not committed, or when the branch moves while the step runs, it
// skips (ADR 0007).
export class NewestRelease extends Step<Push> {
  readonly name = 'bump';
  readonly #scope: string;

  constructor({ scope }: NewestReleaseOptions) {
    super();
    this.#scope = scope;
  }

  async run(push: Push): Promise<Outcome> {
    const branch = await push.checkedOut();
    if (branch === undefined) return this.skip('skipped: HEAD is on no branch');
    const branchName = branch.ref.replace(/^refs\/heads\//, '');
    if (
      !push.updates.some(
        (update) =>
          update.kind !== 'delete' &&
          update.localRef === branch.ref &&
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
        `skipped: no lockfile installs a ${this.#scope} package`,
      );
    const newest = await newestVersions(snapshot, names);
    if (newest.kind === 'failed')
      return this.skip(`skipped: ${newest.reason}; the push goes on`);
    const isBehind = (name: string, found: ReadonlySet<string>) =>
      [...found].some((version) => version !== newest.versions.get(name));
    const behind = folders.filter((folder) =>
      [...(locked.get(folder) ?? new Map<string, Set<string>>())].some(
        ([name, found]) => isBehind(name, found),
      ),
    );
    if (behind.length === 0)
      return this.pass(
        `${this.#scope} packages are at ${[...new Set(newest.versions.values())].join(', ')}`,
      );
    // The newest versions of the packages that are behind.
    const versions = [
      ...new Set(
        behind.flatMap((folder) =>
          [...(locked.get(folder) ?? new Map<string, Set<string>>())]
            .filter(([name, found]) => isBehind(name, found))
            .map(([name]) => newest.versions.get(name) ?? ''),
        ),
      ),
    ].join(', ');
    const manifests = await movedPins(
      snapshot.folder,
      behind,
      this.#scope,
      newest.versions,
    );
    const lockfiles = behind.map((folder) =>
      posix.join(folder, 'package-lock.json'),
    );
    const migrated: string[] = [];
    let result;
    try {
      result = await push.commitToBranch(branch, {
        paths: [...lockfiles, ...manifests.keys()],
        message: `chore(deps): ${this.#scope} packages move to ${versions}`,
        work: async (bump) => {
          for (const [path, text] of manifests)
            await writeFile(join(bump.folder, path), text);
          // `install` takes the moved pins. `update` then moves each
          // package of the scope that comes in through another package, such
          // as a third party, to the newest version that its range allows.
          for (const folder of behind) {
            await updateLockfile(bump, folder, ['install']);
            await updateLockfile(bump, folder, [
              'update',
              ...(locked.get(folder)?.keys() ?? []),
            ]);
          }
          migrated.push(...(await migrate(bump, snapshot.folder, behind)));
          await keptOutsideLinks(snapshot.folder, bump.folder, behind);
        },
      });
    } catch (error) {
      if (error instanceof MigrationError)
        return this.fail(`${error.message}:\n${error.output}`);
      if (error instanceof DroppedLinksError)
        return this.skip(
          [
            `skipped: ${this.#scope} packages are behind ${versions}, but npm dropped these links to another checkout, so nothing is committed:`,
            ...error.links.map((line) => `  ${line}`),
          ].join('\n'),
        );
      if (!(error instanceof LockfileUpdateError)) throw error;
      if (error.stillReaching)
        return this.skip(
          `skipped: ${this.#scope} ${versions} is still reaching npm; the next push takes it`,
        );
      return this.fail(`${error.message}:\n${error.stderr}`);
    }
    switch (result.kind) {
      case 'uncommitted':
        return this.skip(
          [
            `skipped: ${this.#scope} packages are behind ${versions}, but these files have changes that are not committed:`,
            ...result.paths.map((path) => `  ${path}`),
          ].join('\n'),
        );
      case 'unchanged':
        return this.skip(
          `skipped: ${this.#scope} packages are behind ${versions}, but no pin and no lockfile moved: a range of another package excludes the newest version`,
        );
      case 'busy':
        return this.skip(
          `skipped: ${this.#scope} packages are behind ${versions}, but another git command holds index.lock, so nothing is committed`,
        );
      case 'moved':
        return this.skip(
          `skipped: ${branchName} moved while the step ran, so nothing is committed: ${result.reason}`,
        );
      case 'committed': {
        const moved = lockfiles.filter((path) => result.paths.includes(path));
        const installed = await push.installWorkingTree(
          moved
            .filter((path) => result.placed.includes(path))
            .map((path) => posix.dirname(path)),
        );
        const count = `${moved.length} ${moved.length === 1 ? 'lockfile' : 'lockfiles'}`;
        return this.fail(
          [
            `${this.#scope} packages moved to ${versions} in ${count} as ${result.sha.slice(0, 7)}; push again`,
            ...migrated,
            ...result.notices,
            ...installed.flatMap(({ status, stderr }, index) =>
              status === 0
                ? []
                : [
                    `npm ci failed in ${posix.dirname(moved[index] ?? '')}: ${stderr.trim()}`,
                  ],
            ),
          ].join('\n'),
        );
      }
    }
  }

  // The versions of each package of the scope that each lockfile installs
  // from the registry: folder → name → versions.
  async #locked(
    root: string,
    folders: readonly string[],
  ): Promise<Map<string, Map<string, Set<string>>>> {
    const locked = new Map<string, Map<string, Set<string>>>();
    for (const folder of folders) {
      const installs = new Map<string, Set<string>>();
      const lockfile = Lockfile.parse(
        await readFile(join(root, folder, 'package-lock.json'), 'utf8'),
      );
      for (const { name, version, fromRegistry } of lockfile
        .thirdParty()
        .values())
        if (
          name.startsWith(`${this.#scope}/`) &&
          fromRegistry &&
          version !== undefined
        )
          installs.set(name, (installs.get(name) ?? new Set()).add(version));
      locked.set(folder, installs);
    }
    return locked;
  }
}

// Runs npm with `--package-lock-only` in a folder of the snapshot.
async function updateLockfile(
  bump: PrivateSnapshot,
  folder: string,
  command: readonly string[],
): Promise<void> {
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
    throw new LockfileUpdateError(command[0] ?? '', folder, npm.stderr.trim());
}

// Runs the Nx migrations of @zukhruf/nx in each folder with an nx.json whose
// lockfile moved it, after the lockfiles moved: those of the versions above
// the one that the lockfile of `before` installs, up to the one that the
// moved lockfile installs, as nx's own two phases do. The first phase reads
// the migrations of the new version from the registry and writes
// migrations.json only when the range holds one. Only then does the snapshot
// link the packages of the moved lockfiles, so the second phase loads the
// migrations of the new version. It installs nothing and commits nothing:
// the bump commits what the migrations wrote. Gives a line for each folder
// where migrations ran.
async function migrate(
  bump: PrivateSnapshot,
  before: string,
  folders: readonly string[],
): Promise<string[]> {
  const ran: string[] = [];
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
    };
    await nx([
      'migrate',
      `${MIGRATING}@${to}`,
      `--from=${MIGRATING}@${from}`,
      '--agentic=false',
    ]);
    const plan = join(bump.folder, folder, 'migrations.json');
    if (!existsSync(plan)) continue;
    if (!relinked) await bump.relinkPackages();
    relinked = true;
    await nx([
      'migrate',
      '--run-migrations=migrations.json',
      '--skip-install',
      '--create-commits=false',
      '--agentic=false',
    ]);
    await rm(plan);
    // A migration can change a package.json; nx installs nothing under
    // --skip-install, so the lockfile takes the change here.
    await updateLockfile(bump, folder, ['install']);
    ran.push(
      `ran the ${MIGRATING} migrations after ${from} up to ${to} in ${folder}`,
    );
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

type Newest =
  | { readonly kind: 'found'; readonly versions: ReadonlyMap<string, string> }
  | { readonly kind: 'failed'; readonly reason: string };

// The version of npm's `latest` dist-tag of each package, all at once, from
// the registry that the repo's .npmrc names.
async function newestVersions(
  snapshot: Snapshot,
  names: readonly string[],
): Promise<Newest> {
  const views = await Promise.all(
    names.map(async (name) => ({
      name,
      view: await snapshot.run('npm', ['view', name, 'dist-tags.latest']),
    })),
  );
  const versions = new Map<string, string>();
  for (const { name, view } of views) {
    // One field prints as its bare value; npm 12 prints `--json` of one
    // package as an array.
    const version = view.stdout.trim();
    if (view.status !== 0 || PIN.exec(version)?.groups?.['style'] !== '')
      return {
        kind: 'failed',
        reason: `npm view ${name} dist-tags.latest failed: ${firstLine(view.stderr) || version}`,
      };
    versions.set(name, version);
  }
  return { kind: 'found', versions };
}

// The new text of each package.json of the folders, and of their workspaces,
// whose pins of the scope move: each exact, `^` or `~` pin to its newest
// version, in its own style. Another spec, such as `file:` or a range, stays.
async function movedPins(
  root: string,
  folders: readonly string[],
  scope: string,
  newest: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  const moved = new Map<string, string>();
  for (const folder of folders) {
    const projects = [
      folder,
      ...(await workspaceFolders(join(root, folder))).map((workspace) =>
        posix.join(folder, workspace),
      ),
    ];
    for (const project of projects) {
      const path = posix.join(project, 'package.json');
      const text = await readFile(join(root, path), 'utf8');
      const manifest: unknown = JSON.parse(text);
      let changed = false;
      for (const section of PINNED) {
        const pins: unknown =
          typeof manifest === 'object' && manifest !== null
            ? Reflect.get(manifest, section)
            : undefined;
        if (typeof pins !== 'object' || pins === null) continue;
        for (const [name, pin] of Object.entries(pins)) {
          const version = newest.get(name);
          const style =
            typeof pin === 'string'
              ? PIN.exec(pin)?.groups?.['style']
              : undefined;
          // file:, workspace: and other non-version pins have no style and stay.
          if (
            !name.startsWith(`${scope}/`) ||
            version === undefined ||
            style === undefined
          )
            continue;
          const next = `${style}${version}`;
          if (pin === next) continue;
          Reflect.set(pins, name, next);
          changed = true;
        }
      }
      if (changed) moved.set(path, serialized(text, manifest));
    }
  }
  return moved;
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
