/**
 * Waits for the work the call started, then rejects with the caller's
 * reason when the signal aborted meanwhile. An abort is no failure, as in an
 * `ErrGroup` of `@zukhruf/async`: the error the work gives on its abort is
 * dropped, and a work that ignored the signal and answered gives nothing
 * (ADR 0029). The counterpart of `untilAborted`, which rejects at once.
 */
export const untilSettled = async <T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> => {
  try {
    return await work;
  } finally {
    signal?.throwIfAborted();
  }
};
