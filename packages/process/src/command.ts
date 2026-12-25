import type { Clock } from '@zukhruf/async';

import type { Completed, Environment } from './end.ts';
import { type Target, runTarget, startTarget } from './launch.ts';
import type {
  Process,
  ReadyLine,
  StartedBase,
  StderrOption,
  StdinOption,
  StdoutOption,
} from './started-process.ts';

export interface CommandOptions {
  /** The whole environment of the process (ADR 0003). */
  readonly env: Environment;
  /**
   * The clock of the waits that `grace` limits (root ADR 0004). An app gives
   * `globalThis`, and a test gives a clock that it moves. Whether a process is
   * gone is read in real time, whatever the clock.
   */
  readonly clock: Clock;
  readonly cwd?: string;
  /**
   * Milliseconds from SIGTERM to SIGKILL, and the most that a stop then waits
   * for the outputs and the IPC channel of a `NodeCommand` that a process
   * outside the group holds open. On Windows, where a stop kills at once, only
   * the second (ADR 0021). Default 5000.
   */
  readonly grace?: number;
  /** Names the process in each error. Default: the file. */
  readonly name?: string;
}

export interface RunOptions {
  /** Written to stdin, and then stdin ends. */
  readonly input?: string | Uint8Array;
  /** An abort stops the process and rejects with the reason. */
  readonly signal?: AbortSignal;
}

export interface Starting {
  /** An abort stops the process; before ready, the start rejects with the reason. */
  readonly signal?: AbortSignal;
}

/**
 * Each stdio option types the process that `start()` gives (ADR 0016). The
 * default is 'pipe' for each.
 */
export interface StartOptions<
  In extends StdinOption = 'pipe',
  Out extends StdoutOption = 'pipe',
  Err extends StderrOption = 'pipe',
> extends Starting {
  readonly stdin?: In;
  readonly stdout?: Out;
  readonly stderr?: Err;
  /** The first line of stdout that equals the string or matches the expression; only with stdout 'pipe'. */
  readonly ready?: [Out] extends ['pipe']
    ? { readonly line: string | RegExp }
    : never;
}

/** What to run. It starts nothing until `run()` or `start()` (ADR 0010). */
export class Command {
  readonly file: string;
  readonly args: readonly string[];
  readonly #target: Target;

  /** An empty file throws a `TypeError`. */
  constructor(file: string, args: readonly string[], options: CommandOptions) {
    if (file === '')
      throw new TypeError(
        'The file of a command is an empty string: give the name or the path of a program',
      );
    this.file = file;
    this.args = args;
    this.#target = targetOf(file, args, options);
  }

  /** Runs the command to its end, and gives its end and its output. */
  run({ input, signal }: RunOptions = {}): Promise<Completed> {
    return runTarget(this.#target, { input, signal, ipc: false });
  }

  /** Starts the command, and resolves at its ready line, which the process gives as `readyLine` (ADR 0006). */
  start<In extends StdinOption = 'pipe', Err extends StderrOption = 'pipe'>(
    options: StartOptions<In, 'pipe', Err> & {
      readonly ready: { readonly line: string | RegExp };
    },
  ): Promise<Process<In, 'pipe', Err> & ReadyLine>;
  /** Starts the command, and resolves when it is ready (ADR 0006); the options type the process (ADR 0016). */
  start<
    In extends StdinOption = 'pipe',
    Out extends StdoutOption = 'pipe',
    Err extends StderrOption = 'pipe',
  >(options?: StartOptions<In, Out, Err>): Promise<Process<In, Out, Err>>;
  // The signatures above tie the type to the options, which no runtime value proves.
  async start(
    options: Starting & {
      readonly stdin?: StdinOption;
      readonly stdout?: StdoutOption;
      readonly stderr?: StderrOption;
      readonly ready?: { readonly line: string | RegExp };
    } = {},
  ): Promise<StartedBase> {
    const { ready } = options;
    const { started, found } = await startTarget(this.#target, {
      stdin: options.stdin ?? 'pipe',
      stdout: options.stdout ?? 'pipe',
      stderr: options.stderr ?? 'pipe',
      signal: options.signal,
      ready:
        ready === undefined
          ? undefined
          : (launched) => launched.ready(ready.line),
      channel: undefined,
    });
    return Object.assign(started, found);
  }
}

/** The command with its defaults: a grace of 5 seconds, and the file as its name. */
export function targetOf(
  file: string,
  args: readonly string[],
  options: CommandOptions,
): Target {
  return {
    file,
    args,
    env: options.env,
    clock: options.clock,
    cwd: options.cwd,
    grace: options.grace ?? 5000,
    name: options.name ?? file,
  };
}
