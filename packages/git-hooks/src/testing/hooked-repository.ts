import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Command, ExitError } from '@zukhruf/process';

const packageEntry = import.meta.resolve('../index.ts');

/**
 * The folders of the programs that the hook and its tests start, where this
 * machine keeps them: /usr/bin on macOS and Ubuntu, a folder in /nix/store on
 * NixOS, whose /usr/bin and /bin hold only env and sh. A copy of the
 * toolFolders of packages/nx/src/testing/workspace.ts (docs/copied-code.md).
 */
const toolFolders = [
  ...new Set(
    await Promise.all(
      ['git', 'npm', 'tar'].map(async (tool) => {
        const found = await new Command('sh', ['-c', `command -v ${tool}`], {
          env: process.env,
          clock: globalThis,
        }).run();
        if (found.exitCode !== 0) {
          throw new ExitError(`command -v ${tool}`, found);
        }
        return dirname(found.stdout.trim());
      }),
    ),
  ),
];

// git and the hook see none of the user's git config and no environment of the
// Nx task that runs this test, except NODE_OPTIONS.
export function isolatedEnvironment(home: string) {
  return {
    // A real hook inherits the user's NODE_OPTIONS, so the hook here gets the
    // runner's, and a module that the runner preloads loads in the hook too.
    ...(process.env.NODE_OPTIONS === undefined
      ? {}
      : { NODE_OPTIONS: process.env.NODE_OPTIONS }),
    PATH: [
      ...new Set([
        dirname(process.execPath),
        ...toolFolders,
        '/usr/bin',
        '/bin',
      ]),
    ].join(':'),
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

// The hook is `.husky/<name>.ts`, reached through the committed link
// `.husky/<name>`, as a repo installs it.
export async function installHook(root: string, name: string, hook: string) {
  await mkdir(join(root, '.husky'), { recursive: true });
  await writeFile(
    join(root, `.husky/${name}.ts`),
    `#!/usr/bin/env node\n${hook.replaceAll('@zukhruf/git-hooks', packageEntry)}`,
  );
  await chmod(join(root, `.husky/${name}.ts`), 0o755);
  await symlink(`${name}.ts`, join(root, `.husky/${name}`));
}

// Runs a git command that a hook can refuse: the refusal is an exit code and
// its output, and an end by a signal throws an ExitError.
export async function hookedGit(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
) {
  const run = await new Command('git', args, {
    env: options.env,
    clock: globalThis,
    cwd: options.cwd,
  }).run();
  if (run.exitCode === undefined) throw new ExitError('git', run);
  return { code: run.exitCode, stdout: run.stdout, stderr: run.stderr };
}
