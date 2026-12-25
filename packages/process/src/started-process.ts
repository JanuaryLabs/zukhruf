import { once } from 'node:events';
import type { Socket } from 'node:net';
import { type Interface, createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';

import {
  IdleHandle,
  Latch,
  Lock,
  RefCount,
  type Referable,
  untilAborted,
} from '@zukhruf/async';

import type { End } from './end.ts';
import type { KeptOutput } from './kept-output.ts';
import { ProcessEndedError } from './process-ended-error.ts';

/** Where stdin of a started process comes from. A started process never reads the stdin of this program (ADR 0011). */
export type StdinOption = 'pipe' | 'ignore' | Socket;
/** 'pipe' gives lines, 'stream' gives the bytes (ADR 0016); 'inherit' writes to the stdout of this program. */
export type StdoutOption = 'pipe' | 'stream' | 'ignore' | 'inherit' | Socket;
/** 'pipe' keeps a tail, 'stream' gives the bytes (ADR 0016); 'inherit' writes to the stderr of this program. */
export type StderrOption = 'pipe' | 'stream' | 'ignore' | 'inherit';

/** What every started process has, whatever its stdio. */
export interface StartedBase extends AsyncDisposable {
  readonly name: string;
  /**
   * The pid of the program, which leads its process group. On Windows, for a
   * `.cmd` file, that of the `cmd.exe` that runs it.
   *
   * On macOS and Linux it is first the pid of the keeper, which becomes the
   * program (ADR 0004). A start with no `ready` resolves before that, and for
   * that moment `ps` can show the arguments of the program in more than one
   * process. From `ready` on they are in this one.
   */
  readonly pid: number;
  /**
   * Settles with the end when the program has exited, also while another
   * process holds its output or the caller has left output unread (ADR 0020).
   * Output can still come: `ended` waits for it.
   */
  readonly exited: Promise<End>;
  /** Settles once, with the end, when the program has exited and its outputs have closed. */
  readonly ended: Promise<End>;
  /**
   * Sends `name` to the program alone (ADR 0012), or with `to: 'group'` to
   * each member of its process group (ADR 0015). True when it was sent; false
   * when the program had ended, or the group had no member left.
   *
   * On Windows it ends the program, or with `to: 'group'` also what the program
   * started, whatever the name; SIGWINCH, SIGSTOP and SIGCONT throw (ADR 0021).
   */
  signal(name: NodeJS.Signals, options?: SignalOptions): boolean;
  /**
   * SIGTERM and SIGCONT to the group, SIGKILL to the group after the grace.
   * Once the program has exited and no member of the group can run on, it waits
   * for the outputs and the IPC channel of a `NodeCommand` at most the grace,
   * and then closes those that a process outside the group still holds (ADR
   * 0020). It only ends the wait for a channel with a handle that no process
   * has acknowledged.
   * It keeps this program running until the end, also after `unref()`.
   *
   * On Windows it kills the program and what it started at once, and then waits
   * for the outputs and the channel in the same way (ADR 0021).
   */
  stop(): Promise<End>;
  /** Undoes `unref()`: this program runs until the process ends, as for a new process. */
  ref(): void;
  /**
   * Lets this program end while the process runs. The process then ends with
   * it (ADR 0018). A wait for `exited`, for `ended` or for a line no longer
   * keeps this program running.
   */
  unref(): void;
}

/** The stdin of a start with stdin 'pipe'. */
export interface PipedStdin {
  readonly stdin: Writable;
}

/** The stdout of a start with stdout 'pipe'. */
export interface StdoutLines {
  /**
   * The lines of stdout from the first one, also those before the call. It
   * fails with an `OutputCutError` when a stop cut stdout, after the last whole
   * line held.
   */
  lines(): AsyncIterable<string>;
}

/** What a start with `ready: { line }` waited for. */
export interface ReadyLine {
  /** The whole line that matched. `lines()` gives it too. */
  readonly readyLine: string;
}

/** The stdout of a start with stdout 'stream'. */
export interface StdoutStream {
  /**
   * The bytes of stdout from the first one, also those before the read. It
   * fails with an `OutputCutError` when a stop cut it. Destroying it, or
   * leaving a `for await` loop over it, closes the pipe: the next write of the
   * process fails.
   */
  readonly stdout: Readable;
}

/** The stderr of a start with stderr 'pipe'. */
export interface StderrTail {
  /** The last 16 384 characters of stderr. */
  stderrTail(): string;
}

/** The stderr of a start with stderr 'stream'. */
export interface StderrStream {
  /**
   * The bytes of stderr from the first one, also those before the read. It
   * fails with an `OutputCutError` when a stop cut it. Destroying it, or
   * leaving a `for await` loop over it, closes the pipe: the next write of the
   * process fails.
   */
  readonly stderr: Readable;
}

/**
 * A started process, typed by its stdio as Bun's `Subprocess<In, Out, Err>`
 * (ADR 0016): it has only the members that its options give. Only `start()`
 * of a command gives one (ADR 0010). `Process` alone is any started process,
 * with the members that every one has; a start with the default options gives
 * a `Process<'pipe', 'pipe', 'pipe'>`.
 */
export type Process<
  In extends StdinOption = StdinOption,
  Out extends StdoutOption = StdoutOption,
  Err extends StderrOption = StderrOption,
> = StartedBase &
  ([In] extends ['pipe'] ? PipedStdin : unknown) &
  ([Out] extends ['pipe']
    ? StdoutLines
    : [Out] extends ['stream']
      ? StdoutStream
      : unknown) &
  ([Err] extends ['pipe']
    ? StderrTail
    : [Err] extends ['stream']
      ? StderrStream
      : unknown);

export interface SignalOptions {
  /** Who gets the signal: the program, the default, or each member of its group. */
  readonly to?: 'program' | 'group';
}

/** A started process with its stdin and stdout piped, whatever its stderr. `Coprocess` takes one. */
export type PipedProcess =
  | Process<'pipe', 'pipe', 'pipe'>
  | Process<'pipe', 'pipe', 'stream' | 'ignore' | 'inherit'>;

/** The size of the stderr tail (ADR 0006). */
export const TAIL = 16 * 1024;

/**
 * The stdout lines and the stderr tail of a child. Build it in the tick of the
 * spawn: when the child exits, Node.js resumes each stdio stream that has no
 * reader yet and drops its data (probed 2026-11-27). It keeps each line that a
 * reader took, so a later reader gets them too.
 */
export class Output {
  readonly readline: Interface;
  /** Aborts once the program is gone and this program has read what it left in stdout and stderr. */
  readonly programRead = new AbortController();
  readonly #stdout: KeptOutput;
  readonly #lines: AsyncIterator<string>;
  /** The lines that readline gave and no reader took. */
  #waiting = 0;
  readonly #seen: string[] = [];
  readonly #reading = new Lock();
  #stderr = '';

  constructor(stdout: KeptOutput, stderr: Readable | null) {
    this.#stdout = stdout;
    // Widened: `read()` of a KeptOutput gives unknown, which readline's type refuses.
    const input: Readable = stdout;
    this.readline = createInterface({ input, crlfDelay: Infinity });
    this.#lines = this.readline[Symbol.asyncIterator]();
    this.readline.on('line', () => {
      this.#waiting++;
    });
    stderr?.setEncoding('utf8');
    stderr?.on('data', (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-TAIL);
    });
  }

  async *lines(): AsyncGenerator<string> {
    for (let next = 0; ; next++) {
      const line = this.#seen[next] ?? (await this.#readTo(next));
      if (line === undefined) return;
      yield line;
    }
  }

  /**
   * The lines as `lines()` gives them, but they end once the program is gone
   * and no whole line is held, also while another process holds stdout. A line
   * that such a process wrote comes only when it is held before the end.
   */
  async *programLines(): AsyncGenerator<string> {
    for (let next = 0; ; next++) {
      const line = this.#seen[next] ?? (await this.#programLine(next));
      if (line === undefined) return;
      yield line;
    }
  }

  async #programLine(index: number): Promise<string | undefined> {
    const { signal } = this.programRead;
    const line = this.#readTo(index);
    try {
      return await untilAborted(line, signal);
    } catch (error) {
      if (error !== signal.reason) throw error;
    }
    const stdout = this.#stdout;
    while (this.#seen.length <= index && stdout.open) {
      if (this.#waiting === 0 && !stdout.holdsMore) return undefined;
      await setImmediate();
    }
    // A closed stdout also gives a last line with no line end, or its error.
    return line;
  }

  stderrTail(): string {
    return this.#stderr;
  }

  /**
   * The line at `index`, undefined at the end of stdout. One reader at a time
   * reads stdout, and a reader that waited finds the line that the reader
   * before it read, so each line is read once and every reader gets it.
   */
  #readTo(index: number): Promise<string | undefined> {
    return this.#reading.run(
      async () => {
        while (this.#seen.length <= index) {
          // Not while a line waits: a reader slower than the writer would then
          // move all that is held into readline.
          if (this.#waiting === 0) this.#stdout.resume();
          const next = await this.#lines.next();
          if (next.done === true) {
            // readline gives the error of stdout once, and then an end.
            if (this.#stdout.errored) throw this.#stdout.errored;
            return undefined;
          }
          this.#waiting--;
          this.#seen.push(next.value);
        }
        return this.#seen[index];
      },
      { signal: undefined },
    );
  }
}

interface Child<Stdin> {
  readonly pid: number;
  readonly stdin: Stdin;
  readonly output: Output;
  /** stdout with stdout 'stream', else null. */
  readonly stdout: Readable | null;
  /** stderr with stderr 'stream', else null. */
  readonly stderr: Readable | null;
  readonly signal: (name: NodeJS.Signals, to: 'program' | 'group') => boolean;
  /** What of it keeps this program running now. */
  readonly handles: () => readonly Referable[];
}

/**
 * Keeps this program running while a stop waits. The process itself cannot: a
 * caller can unref it during the stop.
 */
const stops = new RefCount(new IdleHandle());

/**
 * The process behind each `Process`. It has every member, and `start()` gives
 * it as the `Process` of its options, which has only those that apply: with
 * stdout or stderr not piped, `lines()` is empty and `stderrTail()` is ''.
 */
export class StartedProcess<Stdin extends Writable | null = Writable | null>
  implements StartedBase, StdoutLines, StderrTail
{
  readonly name: string;
  readonly pid: number;
  readonly stdin: Stdin;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly #exit: Latch<End>;
  readonly #end = new Latch<End>();
  readonly #stop: () => Promise<void>;
  readonly #output: Output;
  readonly #signal: (name: NodeJS.Signals, to: 'program' | 'group') => boolean;
  readonly #handles: () => readonly Referable[];

  constructor(
    child: Child<Stdin>,
    { exit, ended }: { exit: Latch<End>; ended: Promise<End> },
    { name, stop }: { name: string; stop: () => Promise<void> },
  ) {
    this.name = name;
    this.pid = child.pid;
    this.stdin = child.stdin;
    this.stdout = child.stdout;
    this.stderr = child.stderr;
    this.#exit = exit;
    this.#output = child.output;
    this.#signal = child.signal;
    this.#handles = child.handles;
    void ended.then((end) => this.#end.open(end));
    this.#stop = stop;
  }

  get exited(): Promise<End> {
    return this.#exit.wait();
  }

  get ended(): Promise<End> {
    return this.#end.wait();
  }

  lines(): AsyncGenerator<string> {
    return this.#output.lines();
  }

  /** `Output.programLines`, for `ready()` and `Coprocess`. */
  programLines(): AsyncGenerator<string> {
    return this.#output.programLines();
  }

  /** The signal of `Output.programRead`, for `programEnd()` and `Coprocess`. */
  get programRead(): AbortSignal {
    return this.#output.programRead.signal;
  }

  /**
   * The end, once the program is gone and this program has read what it left in
   * stdout and stderr, also while another process holds one of them. Then
   * `stderrTail()` has all that the program wrote.
   */
  async programEnd(): Promise<End> {
    const { programRead } = this;
    if (!programRead.aborted) await once(programRead, 'abort');
    return await this.exited;
  }

  /** The first line that `line` names; rejects when the program exits first, after each whole line that it wrote. */
  async ready(line: string | RegExp): Promise<ReadyLine> {
    const matches =
      typeof line === 'string'
        ? (seen: string) => seen === line
        : (seen: string) => line.test(seen);
    for await (const seen of this.programLines())
      if (matches(seen)) return { readyLine: seen };
    throw new ProcessEndedError(
      this.name,
      await this.programEnd(),
      this.stderrTail(),
      'it was ready',
    );
  }

  stderrTail(): string {
    return this.#output.stderrTail();
  }

  signal(
    name: NodeJS.Signals,
    { to = 'program' }: SignalOptions = {},
  ): boolean {
    return this.#signal(name, to);
  }

  async stop(): Promise<End> {
    using _stop = stops.hold();
    await this.#stop();
    return await this.ended;
  }

  ref(): void {
    for (const handle of this.#handles()) handle.ref();
  }

  unref(): void {
    for (const handle of this.#handles()) handle.unref();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
  }
}
