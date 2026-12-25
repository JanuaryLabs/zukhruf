import { Command, ExitError } from '@zukhruf/process';

/** How a program in a small heap ended. */
export type SmallHeapRun =
  | { readonly end: 'value'; readonly value: unknown }
  | { readonly end: 'out of heap'; readonly stderr: string };

/**
 * Runs `source`, an ES module, in a Node.js process whose heap holds at most
 * `heapMb` MB, with the environment of the tests, until `signal` aborts. Gives
 * the value whose JSON the program wrote to stdout, or, when V8 ended the
 * process at its heap limit, the first lines of its stderr, where V8 names that
 * limit. Throws an `ExitError` for any other end, and the `SyntaxError` of
 * `JSON.parse` when a process that ended with exit 0 wrote no JSON.
 */
export async function inSmallHeap(
  source: string,
  heapMb: number,
  signal: AbortSignal,
): Promise<SmallHeapRun> {
  const run = await new Command(
    process.execPath,
    [`--max-old-space-size=${heapMb}`, '--input-type=module', '--eval', source],
    { env: process.env, clock: globalThis },
  ).run({ signal });
  if (run.exitCode === 0)
    return { end: 'value', value: JSON.parse(run.stdout) };
  if (
    run.signal === 'SIGABRT' &&
    run.stderr.includes('JavaScript heap out of memory')
  )
    return { end: 'out of heap', stderr: run.stderr.slice(0, 1000) };
  throw new ExitError(`The process in a heap of ${heapMb} MB`, run);
}
