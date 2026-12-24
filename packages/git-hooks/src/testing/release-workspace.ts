import assert from 'node:assert/strict';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { CommitMsg } from '../commit-message.ts';
import type { Outcome, Step } from '../step.ts';
import { commitMsg } from '../testing.ts';
import { hookedGit, isolatedEnvironment } from './hooked-repository.ts';
import { toolPackages } from './tool-packages.ts';

// One package of a release workspace: the folder `packages/<name>`, whose
// package.json names it `@probe/<name>`.
export interface ProbePackage {
  readonly name: string;
  // A private package is in no release group that nx makes when nx.json has
  // no release config. False by default.
  readonly private?: boolean;
  // Whether the package has a test target. True by default.
  readonly test?: boolean;
}

export interface ReleaseWorkspaceOptions {
  // The commit-msg steps that each commit runs.
  readonly steps: readonly Step<CommitMsg>[];
  // The release config of nx.json; nx.json has none when it is undefined.
  readonly release?: object | undefined;
  readonly packages: readonly ProbePackage[];
  // The files of the base commit beside the package.json of each package and
  // the files of the workspace, by path relative to the repo.
  readonly files: Readonly<Record<string, string>>;
  // Variables over the isolated environment of the hook, such as a PATH.
  readonly environment?: Readonly<Record<string, string>>;
}

// The change that a commit stages: a line added to each path of `changed`,
// which keeps a package.json valid, and the deletion of each path of
// `deleted`.
export interface StagedChange {
  readonly changed?: readonly string[];
  readonly deleted?: readonly string[];
}

export interface ReleaseWorkspace {
  // The top of the working tree.
  readonly root: string;
  // Leaves a merge in progress: `theirs` is a commit of a side branch,
  // `ours` a commit of the current branch, and git merged the side branch
  // without a commit.
  startMerge(changes: {
    readonly theirs: StagedChange;
    readonly ours: StagedChange;
  }): Promise<void>;
  // Stages the change and runs the steps on the staged commit with the
  // message, as the commit-msg hook runs them.
  commit(message: string, change: StagedChange): Promise<readonly Outcome[]>;
}

// An Nx workspace of npm, in `<top>/repo`, whose nx release group a
// commit-msg step reads: nx and its tool packages from this repo's install,
// and the packages under `packages/`. The build of a package reads each file
// of the package but its tests; its test target reads each file of the
// package. The base commit holds each file.
export async function releaseWorkspace(
  top: string,
  { steps, release, packages, files, environment }: ReleaseWorkspaceOptions,
): Promise<ReleaseWorkspace> {
  const root = join(top, 'repo');
  const hookEnvironment = { ...isolatedEnvironment(top), ...environment };
  const git = async (...args: string[]) => {
    const run = await hookedGit(args, { cwd: root, env: hookEnvironment });
    assert.equal(run.code, 0, run.stderr);
  };
  const write = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  const stage = async ({ changed = [], deleted = [] }: StagedChange) => {
    for (const path of changed) await appendFile(join(root, path), '\n');
    for (const path of deleted) await rm(join(root, path));
    await git('add', ...changed, ...deleted);
  };
  await write('.gitignore', 'node_modules\n.nx\n');
  await git('init', '--quiet');
  await toolPackages(
    root,
    ['nx', '@nx', 'typescript'],
    packages.map(({ name }) => ({
      folder: `packages/${name}`,
      name: `@probe/${name}`,
    })),
  );
  await write(
    'package.json',
    '{ "name": "probe", "private": true, "type": "module", "workspaces": ["packages/*"] }\n',
  );
  await write(
    'nx.json',
    `${JSON.stringify({
      ...(release === undefined ? {} : { release }),
      namedInputs: {
        default: ['{projectRoot}/**/*'],
        production: ['default', '!{projectRoot}/**/*.test.ts'],
      },
      targetDefaults: {
        build: { inputs: ['production'] },
        test: { inputs: ['default'] },
      },
    })}\n`,
  );
  const target = {
    executor: 'nx:run-commands',
    options: { command: 'node --version' },
  };
  for (const { name, private: isPrivate = false, test = true } of packages)
    await write(
      `packages/${name}/package.json`,
      `${JSON.stringify({
        name: `@probe/${name}`,
        version: '0.0.0',
        type: 'module',
        private: isPrivate,
        nx: {
          targets: { build: target, ...(test ? { test: target } : {}) },
        },
      })}\n`,
    );
  for (const [path, content] of Object.entries(files))
    await write(path, content);
  await git('add', '--all');
  await git('commit', '--quiet', '--no-verify', '-m', 'base');
  return {
    root,
    async startMerge({ theirs, ours }) {
      await git('switch', '--quiet', '--create', 'side');
      await stage(theirs);
      await git('commit', '--quiet', '--no-verify', '-m', 'theirs');
      await git('switch', '--quiet', '-');
      await stage(ours);
      await git('commit', '--quiet', '--no-verify', '-m', 'ours');
      await git('merge', '--quiet', '--no-commit', 'side');
    },
    async commit(message, change) {
      await stage(change);
      await writeFile(join(top, 'message'), `${message}\n`);
      return commitMsg(
        { root, environment: hookEnvironment, file: join(top, 'message') },
        steps,
      );
    },
  };
}
