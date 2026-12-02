/**
 * A child that honours its signal, but slowly, as a host's session that
 * cancels its query on the server: on the abort it waits until the test
 * releases it, calls `stopped`, and rejects with an `AbortError` of its own,
 * as `fetch` does. A call that waits for its children settles only after the
 * release; a call that rejects at once settles before it. Without a signal
 * it never settles.
 */
export const stopsWhenReleased = async (
  signal: AbortSignal | undefined,
  release: Promise<void>,
  stopped: () => void,
): Promise<never> => {
  await new Promise((aborted) =>
    signal?.addEventListener('abort', aborted, { once: true }),
  );
  await release;
  stopped();
  throw new DOMException('The search stopped', 'AbortError');
};
