import { type DrainContext, type EvlogPlugin, drainPlugin } from 'evlog';
import {
  type DrainDropReason,
  type PipelineDrainFn,
  createDrainPipeline,
} from 'evlog/pipeline';
import type { DrainFn } from 'evlog/toolkit';

import { type AllowedFields, projectEvent } from './allowed-fields.ts';
import { LogsDroppedWarning } from './logs-dropped-warning.ts';

interface BufferState {
  dropped(): void;
}

// A sink that sends events off the machine through one of evlog's adapters
// (ADR 0009).
export class RemoteSink implements AsyncDisposable {
  readonly #name: string;
  readonly #drain: PipelineDrainFn<DrainContext>;
  readonly #allowedFields: AllowedFields | undefined;
  readonly #reported = new Map<DrainDropReason, number>();

  // A full buffer drops one event for each new one. The first is reported at
  // once, and the others with the next batch that fails or when the buffer is
  // empty again, so the number of warnings does not grow with the load.
  readonly #hasRoom: BufferState = {
    dropped: () => {
      this.#buffer = this.#isFull;
      this.#report('buffer-full');
      void this.#drain.settled().then(() => {
        this.#buffer = this.#hasRoom;
        this.#report('buffer-full');
      });
    },
  };
  readonly #isFull: BufferState = { dropped() {} };
  #buffer = this.#hasRoom;

  constructor(
    name: string,
    send: DrainFn,
    options?: { allowedFields?: AllowedFields },
  ) {
    this.#name = name;
    this.#allowedFields = options?.allowedFields;
    this.#drain = createDrainPipeline<DrainContext>({
      onDropped: (_events, error, reason) => {
        if (reason === 'buffer-full') {
          this.#buffer.dropped();
        } else {
          this.#report(reason, error);
          this.#report('buffer-full');
        }
      },
    })(send);
  }

  // evlog gives onDropped the whole batch, also when the store refused a part
  // of it: only stats() has the number of events that were lost.
  #report(reason: DrainDropReason, cause?: Error): void {
    const dropped = this.#drain.stats().dropped[reason];
    const count = dropped - (this.#reported.get(reason) ?? 0);
    if (count === 0) return;
    this.#reported.set(reason, dropped);
    process.emitWarning(
      new LogsDroppedWarning(this.#name, count, reason, { cause }),
    );
  }

  // A projected event leaves without the request's headers: they are no
  // listed field.
  plugin(): EvlogPlugin {
    const allowed = this.#allowedFields;
    const drain = this.#drain;
    if (allowed === undefined) return drainPlugin(this.#name, drain);
    return drainPlugin(this.#name, ({ event }) => {
      drain({ event: projectEvent(allowed, event) });
    });
  }

  async flush(): Promise<void> {
    await this.#drain.flush();
    this.#report('buffer-full');
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.flush();
  }
}
