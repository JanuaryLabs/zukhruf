import { type DrainContext, type EvlogPlugin, drainPlugin } from 'evlog';
import { type PipelineDrainFn, createDrainPipeline } from 'evlog/pipeline';
import type { DrainFn } from 'evlog/toolkit';

import { type AllowedFields, projectEvent } from './allowed-fields.ts';
import { LogsDroppedWarning } from './logs-dropped-warning.ts';

// A sink that sends events off the machine through one of evlog's adapters
// (ADR 0009).
export class RemoteSink implements AsyncDisposable {
  readonly #name: string;
  readonly #drain: PipelineDrainFn<DrainContext>;
  readonly #allowedFields: AllowedFields | undefined;

  constructor(
    name: string,
    send: DrainFn,
    options?: { allowedFields?: AllowedFields },
  ) {
    this.#name = name;
    this.#allowedFields = options?.allowedFields;
    this.#drain = createDrainPipeline<DrainContext>({
      onDropped: (events, error, reason) => {
        process.emitWarning(
          new LogsDroppedWarning(name, events.length, reason, {
            cause: error,
          }),
        );
      },
    })(send);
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

  flush(): Promise<void> {
    return this.#drain.flush();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.flush();
  }
}
