import { Latch } from '@zukhruf/async';

import type { End } from './end.ts';
import { ProcessEndedError } from './process-ended-error.ts';
import type { PipedProcess } from './started-process.ts';

/**
 * The JSON-lines view of a started process (ADR 0007): one JSON value on each
 * line of stdin and of stdout. What a value means is the caller's protocol:
 * one answer for each request, or many lines until one says the work is done.
 */
export class Coprocess implements AsyncDisposable {
  readonly process: PipedProcess;
  readonly #lines: AsyncIterator<string>;
  readonly #ended = new Latch<ProcessEndedError>();

  constructor(process: PipedProcess) {
    this.process = process;
    this.#lines = process.lines()[Symbol.asyncIterator]();
    void process.ended.then((end) =>
      this.#ended.open(
        new ProcessEndedError(
          process.name,
          end,
          // A process whose stderr is not piped keeps no tail (ADR 0016).
          'stderrTail' in process ? process.stderrTail() : '',
          'it sent a line',
        ),
      ),
    );
  }

  /**
   * Resolves once, when the process has ended, with the error that each receive
   * after the last value rejects with. After a cut, one receive rejects with the
   * `OutputCutError` before those.
   */
  exited(): Promise<ProcessEndedError> {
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
   * The next value of stdout. Each line comes before the end, also a line
   * written just before it; after the last line, it rejects with the error
   * that exited() resolves with. When a stop cut stdout, one receive after the
   * last whole line held rejects with the `OutputCutError` first. A line that
   * is not JSON fails only its own receive.
   */
  async receive(): Promise<unknown> {
    const next = await this.#lines.next();
    if (next.done === true) throw await this.#ended.wait();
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

  /** Ends stdin, which asks the process to finish, and resolves with its end. */
  close(): Promise<End> {
    this.process.stdin.end();
    return this.process.ended;
  }

  /** Stops the process group, as the disposal of `process` does. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.process[Symbol.asyncDispose]();
  }
}
