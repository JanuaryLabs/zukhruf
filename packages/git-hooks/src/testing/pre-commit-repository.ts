import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Command, ExitError } from '@zukhruf/process';

import {
  hookedGit,
  installHook,
  isolatedEnvironment,
} from './hooked-repository.ts';

// A git repo in a temp folder with a hook that a commit runs.
export async function repository(
  root: string,
  hook: string,
  name: 'pre-commit' | 'commit-msg' = 'pre-commit',
) {
  const environment = isolatedEnvironment(root);
  const git = async (...args: string[]) => {
    const run = await new Command('git', args, {
      env: environment,
      clock: globalThis,
      cwd: root,
    }).run();
    if (run.exitCode !== 0) throw new ExitError('git', run);
    return run.stdout;
  };
  await git('init', '--quiet', '--initial-branch=main');
  await writeFile(join(root, 'package.json'), '{ "type": "module" }\n');
  await writeFile(join(root, '.prettierrc'), '{ "singleQuote": true }\n');
  await installHook(root, name, hook);
  // `gitOptions` go before `commit`, such as `--git-dir`. `commitArgs` go
  // after the message, such as `-a` or `--only -- <paths>`.
  const commitWith = (
    gitOptions: readonly string[],
    message: string,
    ...commitArgs: string[]
  ) =>
    hookedGit(
      [
        '-c',
        'core.hooksPath=.husky',
        ...gitOptions,
        'commit',
        '--quiet',
        '-m',
        message,
        ...commitArgs,
      ],
      { cwd: root, env: environment },
    );
  return {
    root,
    git,
    write: (path: string, content: string) =>
      writeFile(join(root, path), content),
    commitWith,
    commit: (message: string, ...gitOptions: string[]) =>
      commitWith(gitOptions, message),
  };
}
