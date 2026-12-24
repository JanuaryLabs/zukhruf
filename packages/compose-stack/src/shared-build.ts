import { Future, untilAborted } from '@zukhruf/async';

interface Attempt {
  readonly ended: Future<void>;
  readonly stop: AbortController;
  waiting: number;
}

/** Whether a build runs or gave its images. One that failed or stopped gives `none` again. */
type State = { phase: 'none' } | { phase: 'begun'; attempt: Attempt };

/**
 * A build that runs once for all who wait for it. A failure rejects each of
 * them, and the next caller tries again. When the last one leaves, the build
 * stops, and that caller waits for its end, so nothing is built after it.
 */
export class SharedBuild {
  #state: State = { phase: 'none' };

  async wait(
    build: (signal: AbortSignal) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (this.#state.phase === 'none')
      this.#state = { phase: 'begun', attempt: begin(build) };
    const { attempt } = this.#state;
    attempt.waiting++;
    try {
      await untilAborted(attempt.ended.wait(), signal);
    } catch (error) {
      if (attempt.waiting === 1) {
        this.#state = { phase: 'none' };
        attempt.stop.abort(error);
        await Promise.allSettled([attempt.ended.wait()]);
      }
      throw error;
    } finally {
      attempt.waiting--;
    }
  }
}

function begin(build: (signal: AbortSignal) => Promise<void>): Attempt {
  const stop = new AbortController();
  return { stop, waiting: 0, ended: Future.run(() => build(stop.signal)) };
}
