import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Command } from '@zukhruf/process';

// The script stands beside the plugin, `.ts` in the source and `.js` in the build.
const plugin = fileURLToPath(import.meta.resolve('@zukhruf/nx/dataset'));
const script = join(dirname(plugin), 'scripts', `check${extname(plugin)}`);

/** Runs the script of the dataset target in the folder, as the target does: its exit code and each line that it prints. */
export async function datasetCheck(folder: string) {
  const { exitCode, stdout, stderr } = await new Command(
    process.execPath,
    ['--conditions=@zukhruf/source', script],
    { cwd: folder, env: process.env, clock: globalThis },
  ).run();
  return {
    exitCode,
    lines: `${stdout}${stderr}`.split('\n').filter((line) => line !== ''),
  };
}
