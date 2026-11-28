import { isErrno } from '@zukhruf/fs';
import { Command, ExitError, StartError } from '@zukhruf/process';

/**
 * Whether OpenTofu runs on this machine: false when `tofu` is not on the PATH,
 * so the tests that need it skip. A `tofu` that starts and fails throws, so a
 * broken install fails the test file instead of skipping it.
 */
export const tofuOnPath: boolean = await new Command('tofu', ['version'], {
  env: process.env,
  clock: globalThis,
})
  .run()
  .then(
    (run) => {
      if (run.exitCode !== 0) throw new ExitError('tofu version', run);
      return true;
    },
    (error: unknown) => {
      if (error instanceof StartError && isErrno(error.cause, 'ENOENT')) {
        return false;
      }
      throw error;
    },
  );
