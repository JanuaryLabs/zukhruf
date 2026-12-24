import { join } from 'node:path';

import { Command, type Environment, ExitError } from '@zukhruf/process';

import type { Design } from '../src/index.ts';
import type { Pin } from './scoreboard.ts';

const PACKAGE_FOLDER = join(import.meta.dirname, '..');

// The pin of a design that the package runs now. The commit is HEAD, and it
// holds this detector only when src/ has no change that is not committed:
// committed() says so.
export async function currentPin(
  design: Design,
  env: Environment,
): Promise<Pin> {
  return { commit: await git(env, 'rev-parse', 'HEAD'), design };
}

export async function committed(env: Environment): Promise<boolean> {
  return (await git(env, 'status', '--porcelain', '--', 'src')) === '';
}

async function git(
  env: Environment,
  command: string,
  ...args: string[]
): Promise<string> {
  const run = await new Command('git', [command, ...args], {
    env,
    clock: globalThis,
    cwd: PACKAGE_FOLDER,
  }).run();
  if (run.exitCode !== 0) throw new ExitError(`git ${command}`, run);
  return run.stdout.trim();
}
