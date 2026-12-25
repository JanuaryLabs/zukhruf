import type { Socket } from 'node:net';
import { finished, pipeline } from 'node:stream/promises';

import type { Clock } from '@zukhruf/async';

import { Channel } from './channel.ts';
import type { Stream, Toxic, ToxicStub } from './toxic.ts';

/** What a connection gives each stage of its streams. */
export interface Sockets {
  readonly clock: Clock;
  reset(): void;
  close(): void;
}

/** Where a part of a stream sends its chunks: the input of the next stage, or of the socket that receives. */
interface Outlet {
  output: Channel;
}

/** One toxic on one stream of one connection: it gives its toxic a `ToxicStub`. */
class Stage implements Outlet {
  readonly key: object;
  readonly input = new Channel();
  output: Channel;
  readonly #removal = new AbortController();
  readonly signal: AbortSignal;

  constructor(key: object, output: Channel, disposal: AbortSignal) {
    this.key = key;
    this.output = output;
    this.signal = AbortSignal.any([this.#removal.signal, disposal]);
  }

  remove(): void {
    this.#removal.abort();
  }

  /**
   * Resolves `true` when the stage stopped at its removal and the stream goes
   * on without it. An end, a close or an error that the toxic saw is still in
   * the input then, so it goes on with the chunks that the toxic did not take.
   * A return sends a close on when the input closed, as each Toxiproxy toxic
   * calls `stub.Close()` at a `nil` chunk, and an end otherwise; neither
   * follows a close that the toxic made itself.
   */
  async run(toxic: Toxic, stub: ToxicStub): Promise<boolean> {
    try {
      await toxic.pipe(this.#chunks(), stub);
    } catch (error) {
      if (!this.signal.aborted || error !== this.signal.reason) {
        this.output.fail(error);
        return false;
      }
    }
    if (this.signal.aborted) return true;
    if (this.input.closed) this.output.close();
    else this.output.end();
    return false;
  }

  async *#chunks(): AsyncGenerator<Buffer> {
    for (;;) {
      const item = await this.input.take(this.signal);
      if (item === undefined) return;
      if (item.kind === 'chunk') {
        yield item.chunk;
        continue;
      }
      if (item.kind === 'end' || item.kind === 'close') return;
      throw item.error;
    }
  }
}

/**
 * One stream of one connection: the chunks of the socket that sends, through
 * a stage for each toxic of the stream in the order of their adds, into the
 * socket that receives. Toxiproxy's `ToxicLink`.
 */
export class ToxicLink {
  readonly stream: Stream;
  readonly #sockets: Sockets;
  readonly #disposal: AbortSignal;
  readonly #tail = new Channel();
  readonly #head: Outlet = { output: this.#tail };
  readonly #stages: Stage[] = [];

  constructor(stream: Stream, sockets: Sockets, disposal: AbortSignal) {
    this.stream = stream;
    this.#sockets = sockets;
    this.#disposal = disposal;
  }

  /** Forwards from `from` to `to`; the read of `from` is a generator, so its error reaches the toxics and does not destroy `to` (ADR 0003). */
  run(from: Socket, to: Socket): void {
    pipeline(
      async function* (): AsyncGenerator<Buffer> {
        yield* from.iterator({ destroyOnReturn: false });
      },
      (source: AsyncIterable<Buffer>) => this.#flow(source, to),
      to,
    ).catch(ignore);
  }

  add(key: object, toxic: Toxic): void {
    const stage = new Stage(key, this.#tail, this.#disposal);
    (this.#stages.at(-1) ?? this.#head).output = stage.input;
    this.#stages.push(stage);
    const { clock } = this.#sockets;
    const write = (chunk: Buffer) => stage.output.send(chunk);
    const reset = () => this.#sockets.reset();
    const close = () => stage.output.close();
    void stage
      .run(toxic, { clock, signal: stage.signal, write, reset, close })
      .then((removed) => {
        if (removed) this.#unlink(stage);
      });
  }

  remove(key: object): void {
    for (const stage of this.#stages) if (stage.key === key) stage.remove();
  }

  /** The connection has ended: each stage stops as at a removal, and a later write of a toxic rejects, as after a close. */
  end(): void {
    for (const stage of this.#stages) {
      stage.remove();
      stage.input.discard();
    }
    this.#tail.discard();
  }

  /** Toxiproxy's `RemoveToxic`: the chunks that the stage did not take go on, and the stage before sends past it. */
  #unlink(stage: Stage): void {
    const index = this.#stages.indexOf(stage);
    stage.input.moveTo(stage.output);
    (this.#stages[index - 1] ?? this.#head).output = stage.output;
    this.#stages.splice(index, 1);
  }

  /**
   * An error that reaches the end of the stages resets `to`, so its peer sees
   * `ECONNRESET` as at the side that failed. A close ends `to`, and once `to`
   * has flushed what it was given, it destroys both sockets: Toxiproxy's
   * `write`, whose `io.Copy` drains the output before `dest.Close()`.
   */
  async *#flow(
    source: AsyncIterable<Buffer>,
    to: Socket,
  ): AsyncGenerator<Buffer> {
    void this.#read(source);
    for (;;) {
      const item = await this.#tail.take();
      if (item.kind === 'chunk') {
        yield item.chunk;
        continue;
      }
      if (item.kind === 'end') return;
      if (item.kind === 'close') {
        void finished(to, { readable: false })
          .catch(ignore)
          .then(() => this.#sockets.close());
        return;
      }
      if (!to.destroyed) to.resetAndDestroy();
      throw item.error;
    }
  }

  async #read(source: AsyncIterable<Buffer>): Promise<void> {
    try {
      for await (const chunk of source) await this.#head.output.send(chunk);
      this.#head.output.end();
    } catch (error) {
      this.#head.output.fail(error);
    }
  }
}

/** A failed pipeline, or a failed flush before a close, has destroyed the socket that receives; the other stream ends by itself. */
function ignore(): void {}
