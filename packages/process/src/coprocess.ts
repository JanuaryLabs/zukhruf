import { addAbortListener } from 'node:events';

import { Latch } from '@zukhruf/async';

import type { End } from './end.ts';
import { ProcessEndedError } from './process-ended-error.ts';
import { type PipedProcess, StartedProcess } from './started-process.ts';

/**
 * The JSON-lines view of a started process (ADR 0007): one JSON value on each
 * line of stdin and of stdout. What a value means is the caller's protocol:
 * one answer for each request, or many lines until one says the work is done.
 */
export class Coprocess implements AsyncDisposable {
  readonly process: PipedProcess;
  readonly #lines: AsyncIterator<string>;
  /** The error of the receives, made at the exit. */
  readonly #lost = new Latch<ProcessEndedError>();
  /** The error of `ended()`, made when the outputs have closed: its tail can hold more. */
  readonly #ended = new Latch<ProcessEndedError>();

  /** Takes only a process that `start()` of a command gave (ADR 0010); for another object, it throws a `TypeError`. */
  constructor(process: PipedProcess) {
    if (!(process instanceof StartedProcess))
      throw new TypeError(
        'A Coprocess takes a process that start() of a command gave',
      );
    this.process = process;
    this.#lines = process.programLines();
    const openWith = (latch: Latch<ProcessEndedError>) => (end: End) => {
      latch.open(
        new ProcessEndedError(
          process.name,
          end,
          process.stderrTail(),
          'it sent a line',
        ),
      );
    };
    // Also calls the listener when the program was gone before this view.
    addAbortListener(process.programRead, () => {
      void process.exited.then(openWith(this.#lost));
    });
    void process.ended.then(openWith(this.#ended));
  }

  /**
   * Resolves once, when the program has exited and its outputs have closed, with
   * the end and the whole stderr tail in an error. Another process that holds an
   * output delays it. `process.exited` gives the end at the exit.
   */
  ended(): Promise<ProcessEndedError> {
    return this.#ended.wait();
  }

  /**
   * Sends the value as one line. For a value that `JSON.stringify` refuses, or
   * gives no text for, it throws at the call, and nothing is written.
   */
  send(value: unknown): void {
    // Typed as a string, but it is `undefined` for a value with no JSON text,
    // such as a function, or an object whose `toJSON` gives `undefined`.
    // The null replacer changes no byte. It keeps V8 off a fast path that ends the process
    // for a flat text of 256 MiB or more: https://github.com/nodejs/node/issues/66489
    const json: unknown = JSON.stringify(value, null);
    if (typeof json !== 'string')
      throw new TypeError(
        'The value has no JSON text: JSON.stringify gives undefined for it',
      );
    this.process.stdin.write(`${json}\n`);
  }

  /**
   * The next value of stdout. Each whole line that the program wrote comes
   * first, also one written just before its exit. Once the program has exited
   * and no line is left, this and each later receive reject with one
   * `ProcessEndedError`, also while another process holds stdout or stderr. Its
   * `stderr` is the tail read until the exit. A line that such a process writes
   * after the exit comes only when it is held before a receive asks for it.
   *
   * When a stop cut stdout, one receive after the last whole line held rejects
   * with the `OutputCutError` first, unless a receive has already rejected at
   * the exit. A line that is not JSON fails only its own receive.
   */
  async receive(): Promise<unknown> {
    const next = await this.#lines.next();
    if (next.done === true) throw await this.#lost.wait();
    try {
      return JSON.parse(next.value);
    } catch (error) {
      throw new Error(`${this.process.name} gave a line that is not JSON`, {
        cause: error,
      });
    }
  }

  /**
   * Sends a value and receives the one that answers it. It rejects with the
   * error that `send` throws, and then receives nothing.
   */
  async request(value: unknown): Promise<unknown> {
    this.send(value);
    return this.receive();
  }

  /**
   * Ends stdin, which asks the program to finish, and waits for its exit. Then
   * it stops the process, so that nothing stays open here: what is left of the
   * group ends, and an output that a process outside the group still holds
   * closes at most one grace later. It resolves with the end of the program.
   *
   * The wait for the exit has no limit: a program that ignores the end of stdin
   * runs on until the caller stops it.
   *
   * The stop runs on the clock of the command, so a host whose test holds that
   * clock still must give the command the real one (`clock: globalThis`), or a
   * `close()`, a stop or a disposal can stay pending.
   */
  async close(): Promise<End> {
    this.process.stdin.end();
    await this.process.exited;
    return this.process.stop();
  }

  /** Stops the process group, as the disposal of `process` does. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.process[Symbol.asyncDispose]();
  }
}
