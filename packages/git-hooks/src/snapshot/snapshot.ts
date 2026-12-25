import { join } from 'node:path';

import { Command } from '@zukhruf/process';

import type { PrivateSnapshotClone, SnapshotClone } from './snapshots.ts';

// What a command gave: its exit code, or null when a signal ended it, and its
// output. The field names are those of Node's `spawnSync`.
export interface ProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  // More environment variables for the command, over the tool environment.
  readonly env?: Readonly<Record<string, string>>;
  // The folder of the snapshot, relative to its root, where the command runs
  // and where `bin` finds node_modules/.bin: the root by default.
  readonly project?: string;
}

// A commit checked out in a temporary folder, where a step runs its tools.
// Git there sees a clean checkout of the commit. Each command gets the tool
// environment, with NX_DAEMON=false and the nx cache of the state folder.
export class Snapshot {
  readonly folder: string;
  readonly #environment: NodeJS.ProcessEnv;

  constructor(clone: SnapshotClone) {
    this.folder = clone.folder;
    this.#environment = clone.environment;
  }

  // Runs a command from the PATH, or a file at an absolute path, in the
  // snapshot. An exit code other than 0 is a result, not an error. A command
  // that cannot start throws the StartError of @zukhruf/process, whose cause
  // is the error of Node. No shell runs, but on Windows a `.cmd` file runs
  // through `cmd.exe`.
  async run(
    command: string,
    args: readonly string[],
    options: RunOptions = {},
  ): Promise<ProcessResult> {
    const run = await new Command(command, args, {
      env: { ...this.#environment, ...options.env },
      clock: globalThis,
      cwd: join(this.folder, options.project ?? ''),
    }).run();
    return {
      status: run.signal === undefined ? run.exitCode : null,
      stdout: run.stdout,
      stderr: run.stderr,
    };
  }
}

// A snapshot with a node_modules: the packages of each lockfile of the
// commit, the root's and those of the projects outside the workspaces, and
// each workspace package from its folder in the snapshot.
export class PackagedSnapshot extends Snapshot {
  // The nx cache of the state folder, where nx writes the summary of its run.
  readonly nxCacheDirectory: string;

  constructor(clone: SnapshotClone) {
    super(clone);
    this.nxCacheDirectory = clone.nxCacheDirectory;
  }

  // Runs `node_modules/.bin/<name>` of the snapshot, as `run` does. On
  // Windows, npm writes `<name>.cmd` there.
  bin(
    name: string,
    args: readonly string[],
    options: RunOptions = {},
  ): Promise<ProcessResult> {
    return this.run(
      join(
        this.folder,
        options.project ?? '',
        'node_modules/.bin',
        process.platform === 'win32' ? `${name}.cmd` : name,
      ),
      args,
      options,
    );
  }
}

// A packaged snapshot that no other caller shares, where a step writes files.
export class PrivateSnapshot extends PackagedSnapshot {
  readonly #relink: () => Promise<void>;

  constructor(clone: PrivateSnapshotClone) {
    super(clone);
    this.#relink = clone.relink;
  }

  // Links the packages of each lockfile of the snapshot again, as the
  // lockfiles are now: after a work moved a lockfile, the commands of the
  // snapshot load the packages that it names.
  relinkPackages(): Promise<void> {
    return this.#relink();
  }
}
