import { EventEmitter } from 'node:events';

import type { z } from 'zod';

import { Latch } from '@zukhruf/async';
import { type Coprocess, ProcessEndedError } from '@zukhruf/process';

import { HelperExitError } from './helper-exit-error.ts';
import {
  type PowerState,
  type PowerStateChange,
  eventLine,
} from './power-state.ts';
import { WillSleepEvent } from './will-sleep-event.ts';

export interface PowerMonitorEvents {
  willSleep: [sleep: WillSleepEvent];
  change: [change: PowerStateChange];
  error: [error: HelperExitError];
}

/** A running helper and the state that it last wrote. PowerHelper.start() makes one. */
export class PowerMonitor
  extends EventEmitter<PowerMonitorEvents>
  implements AsyncDisposable
{
  #state: PowerState;
  readonly #helper: Coprocess;
  /** Aborted by disposal, or by the signal of the start: the helper's end is then no error. */
  readonly #stopped: AbortSignal;
  readonly #disposal = new AbortController();
  readonly #readingEnded = new Latch();

  constructor(helper: Coprocess, state: PowerState, signal?: AbortSignal) {
    super();
    this.#helper = helper;
    this.#state = state;
    this.#stopped =
      signal === undefined
        ? this.#disposal.signal
        : AbortSignal.any([this.#disposal.signal, signal]);
    void this.#read().finally(() => this.#readingEnded.open());
  }

  get state(): PowerState {
    return this.#state;
  }

  async #read(): Promise<void> {
    for (;;) {
      let line: z.infer<typeof eventLine>;
      try {
        line = eventLine.parse(await this.#helper.receive());
      } catch (error) {
        await this.#end(error);
        return;
      }
      try {
        this.#dispatch(line);
      } catch (error) {
        // A listener threw: report it as any emitter's throwing listener is
        // reported, and keep reading.
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  #dispatch(line: z.infer<typeof eventLine>): void {
    const previous = this.#state;
    if ('change' in line) {
      this.#state = line.change;
      this.emit('change', { previous, current: line.change });
      return;
    }
    const current: PowerState = { ...previous, system: 'sleep' };
    this.#state = current;
    const work: PromiseLike<unknown>[] = [];
    let listening = true;
    try {
      this.emit(
        'willSleep',
        new WillSleepEvent(line.willSleep.from, (promise) => {
          if (!listening)
            throw new DOMException(
              'waitUntil() is called only while the willSleep listeners run',
              'InvalidStateError',
            );
          work.push(promise);
        }),
      );
    } finally {
      listening = false;
      void Promise.allSettled(work).then(() => {
        if (!this.#stopped.aborted)
          this.#helper.send({ acknowledge: line.willSleep.id });
      });
    }
    this.emit('change', { previous, current });
  }

  async #end(error: unknown): Promise<void> {
    if (this.#stopped.aborted) return;
    if (error instanceof ProcessEndedError) {
      this.emit(
        'error',
        new HelperExitError(error.end, error.stderr, { cause: error }),
      );
      return;
    }
    // A line the package cannot read: the helper is not the one it knows.
    await this.#helper[Symbol.asyncDispose]();
    const { end, stderr } = await this.#helper.exited();
    this.emit('error', new HelperExitError(end, stderr, { cause: error }));
  }

  /** Closes the helper's input; the helper ends its connection and exits. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#disposal.abort();
    await this.#helper.close();
    await this.#readingEnded.wait();
  }
}
