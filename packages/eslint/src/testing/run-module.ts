import { Command, type Completed, ExitError } from '@zukhruf/process';

/** Runs `code` as an ES module in a Node process of its own. */
export function runModule(
  code: string,
  args: readonly string[] = [],
): Promise<Completed> {
  return new Command(
    process.execPath,
    ['--input-type=module', '--eval', code, ...args],
    { env: process.env, clock: globalThis },
  ).run();
}

/** What `code` prints, when it ends with exit code 0. */
export async function moduleOutput(code: string): Promise<string> {
  const run = await runModule(code);
  if (run.exitCode !== 0) throw new ExitError('the module', run);
  return run.stdout;
}
