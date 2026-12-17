import { mkdirSync } from 'node:fs';

import {
  type DrainContext,
  type EvlogPlugin,
  type WideEvent,
  drainPlugin,
  getEnvironment,
} from 'evlog';
import { createFsDrain } from 'evlog/fs';
import { type PipelineDrainFn, createDrainPipeline } from 'evlog/pipeline';

import { LogsDroppedWarning } from './logs-dropped-warning.ts';

// The file on the machine. It keeps the whole event, since it stays on the
// machine, in a folder only its owner can read, because a log can hold a
// secret that redaction missed (ADR 0009).
export class FileSink implements AsyncDisposable {
  readonly #drain: PipelineDrainFn<DrainContext>;

  constructor(options: {
    directory: string;
    maxFiles: number;
    maxBytesPerFile: number;
  }) {
    // createFsDrain makes the folder with the default mode (adapters/fs.d.mts
    // has no mode option), so the folder exists before its first write. A
    // folder that already exists keeps its own mode.
    mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    // One event per write: a crash loses no event that waited in a batch, and
    // a local write is cheap (Meddit logging.ts:48-51).
    this.#drain = createDrainPipeline<DrainContext>({
      batch: { size: 1 },
      onDropped: (events, error, reason) => {
        process.emitWarning(
          new LogsDroppedWarning('file', events.length, reason, {
            cause: error,
          }),
        );
      },
    })(
      createFsDrain({
        dir: options.directory,
        maxFiles: options.maxFiles,
        maxSizePerFile: options.maxBytesPerFile,
      }),
    );
  }

  plugin(): EvlogPlugin {
    return drainPlugin('file', this.#drain);
  }

  recordDrop(drop: LogsDroppedWarning): void {
    this.#drain({ event: dropEvent(drop, globalThis) });
  }

  flush(): Promise<void> {
    return this.#drain.flush();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.flush();
  }
}

// The events of the dropped batch stay out: they may hold ids, and this file
// already has them. The record is stamped on the real clock, as evlog stamps
// every event it emits.
function dropEvent(
  drop: LogsDroppedWarning,
  clock: { Date: { now(): number } },
): WideEvent {
  const cause = drop.cause;
  return {
    ...getEnvironment(),
    timestamp: new Date(clock.Date.now()).toISOString(),
    level: 'error',
    message: drop.message,
    sink: drop.sink,
    count: drop.count,
    reason: drop.reason,
    ...(Error.isError(cause) && {
      error: { name: cause.name, message: cause.message },
    }),
  };
}
