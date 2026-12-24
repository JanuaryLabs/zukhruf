import { Backoff, type Clock, delay } from '@zukhruf/async';
import {
  ConnectionFailedError,
  ContainerNotFoundError,
  type OwnedContainer,
} from '@zukhruf/docker';

import { discard } from './create-container.ts';
import {
  type ReaperOptions,
  type StartedReaper,
  startReaper,
} from './start-reaper.ts';

const TRIES = 3;

/** How long a reaper must run to be no failure. Docker takes the same time for its restart policies. */
const LONG_ENOUGH = 10_000;

const PAUSE = new Backoff({
  initial: 1000,
  multiplier: 2,
  max: 2000,
  jitter: { kind: 'none' },
});

/** Gives an owner that lives a new reaper when its reaper is gone. */
export class ReaperWatch {
  readonly #options: ReaperOptions;
  readonly #ended: AbortSignal;
  readonly #clock: Clock;

  /** `ended` aborts when the owner ends, and ends the watch. */
  constructor(options: ReaperOptions, ended: AbortSignal, clock: Clock) {
    this.#options = options;
    this.#ended = ended;
    this.#clock = clock;
  }

  /** Watches until the owner ends, or rejects with the last reason after three failures in a row. */
  async run(first: StartedReaper): Promise<void> {
    const { source } = first;
    let reaper = Promise.resolve(first);
    try {
      for (let failures = 0; ;) {
        try {
          await this.#runLong(await reaper);
          failures = 0;
        } catch (error) {
          const isCut = error instanceof ConnectionFailedError;
          if (!isCut && ++failures === TRIES) throw error;
          await this.#pause(isCut ? 0 : failures - 1);
        }
        reaper = startReaper(this.#options, [source], this.#ended);
      }
    } catch (error) {
      if (!this.#ended.aborted) throw error;
    }
  }

  /** Waits for the end of a reaper, and rejects when it came too early. */
  async #runLong({ container }: StartedReaper): Promise<void> {
    const start = this.#clock.performance.now();
    const how = await this.#end(container);
    const duration = this.#clock.performance.now() - start;
    // With no wait, because a removal that hangs must not hold back the next one.
    void discard(container);
    if (duration < LONG_ENOUGH)
      throw new Error(
        `The reaper ended ${(duration / 1000).toFixed(1)} s after its answer, ${how}.`,
      );
  }

  /** Waits until a reaper ended and its restart policy does not start it again, and tells how it ended. */
  async #end(container: OwnedContainer): Promise<string> {
    const options = { ref: false, signal: this.#ended };
    for (;;) {
      try {
        // Not `next-exit`, which never answers when the exit came before the wait.
        await container.wait({ ...options, condition: 'not-running' });
        const { State } = await container.inspect(options);
        // The engine says that a container runs while it waits for its restart.
        if (State?.Running !== true)
          return `with exit code ${String(State?.ExitCode)}`;
      } catch (error) {
        if (error instanceof ContainerNotFoundError)
          return 'because somebody removed it';
        // Any other error, such as a cut connection, tells nothing about the
        // reaper. When the owner lost its lease too, the pause ends with it.
        await this.#pause(0);
      }
    }
  }

  #pause(retries: number): Promise<void> {
    return delay(PAUSE.duration(retries), {
      clock: this.#clock,
      signal: this.#ended,
      ref: false,
    });
  }
}
