import { Command, type Process } from '@zukhruf/process';

/** The package index, for a program's `import`. */
export const packageIndex = new URL('../index.ts', import.meta.url).href;

export interface StartProgramOptions {
  /** The line of standard output at which the program is ready. */
  readonly ready: string;
  /** The limit of the start, for example `t.signal`. An abort stops the program. */
  readonly signal: AbortSignal;
}

/** Starts `source` as an ES module in its own Node process, and resolves when it prints `ready`. */
export const startProgram = (
  source: string,
  { ready, signal }: StartProgramOptions,
): Promise<Process<'ignore', 'pipe', 'inherit'>> =>
  new Command(process.execPath, ['--input-type=module', '--eval', source], {
    name: 'program',
    env: process.env,
    clock: globalThis,
  }).start({
    stdin: 'ignore',
    stderr: 'inherit',
    ready: { line: ready },
    signal,
  });
