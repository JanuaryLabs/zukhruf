import type { Clock } from 'pg-boss';

// A wait that an abort ends early, resolving rather than rejecting.
export type ClockDelay = Promise<undefined> & { abort(): void };

// pg-boss's waits, scheduled on the configured clock so a test clock fires
// them (node_modules/pg-boss/dist/tools.js:35-80).

// clockDelay: rejects with `error` when the wait runs out, if given.
export function delay(
  clock: Clock,
  ms: number,
  error?: string,
  abortController?: AbortController,
): ClockDelay {
  const controller = abortController ?? new AbortController();
  const promise = new Promise<undefined>((resolve, reject) => {
    const handle = clock.setTimeout(() => {
      controller.signal.removeEventListener('abort', onAbort);
      if (error === undefined) {
        resolve(undefined);
      } else {
        reject(new Error(error));
      }
    }, ms);
    const onAbort = () => {
      clock.clearTimeout(handle);
      resolve(undefined);
    };
    if (controller.signal.aborted) {
      onAbort();
    } else {
      controller.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return Object.assign(promise, {
    abort: () => {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    },
  });
}

// Races `promise` against `seconds` (at least one), rejecting with
// `message` when they run out. Settling aborts the controller either way,
// which is how the deadline cancels itself.
export async function resolveWithinSeconds<T>(
  clock: Clock,
  promise: Promise<T>,
  seconds: number,
  message: string,
  abortController: AbortController,
): Promise<T | undefined> {
  const timeout = Math.max(1, seconds) * 1000;
  const deadline = delay(clock, timeout, message, abortController);
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    deadline.abort();
  }
}
