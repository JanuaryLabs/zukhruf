import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { NodeCommand } from '@zukhruf/process';

/**
 * Runs `source`, an ES module, in a Node.js process whose heap holds at most
 * `heapMb` MB, from the folder of the package, where the dependencies of the
 * tests resolve. Its environment is that of the tests with `environment` over
 * it, and `ENTRY` and `STORE`: the URLs of the main entry point of the package
 * and of `store`, one of its store entry points. Throws when the process ends
 * with another exit than 0, with the first lines of its stderr, where V8 names
 * a heap limit that it reached.
 */
export async function inSmallHeap(
  source: string,
  heapMb: number,
  store: 'postgres' | 'sqlite' | 'sqlserver',
  environment: Readonly<Record<string, string>>,
): Promise<void> {
  const folder = join(import.meta.dirname, '..');
  const run = await new NodeCommand(source, {
    nodeOptions: [
      '--conditions=@zukhruf/source',
      `--max-old-space-size=${heapMb}`,
    ],
    cwd: join(folder, '..'),
    env: {
      ...process.env,
      ...environment,
      ENTRY: pathToFileURL(join(folder, 'index.ts')).href,
      STORE: pathToFileURL(join(folder, `${store}.ts`)).href,
    },
    clock: globalThis,
  }).run();
  if (run.exitCode !== 0)
    throw new Error(
      `The process in a heap of ${heapMb} MB ended with ${run.signal ?? run.exitCode}:\n${run.stderr.slice(0, 1000)}`,
    );
}
