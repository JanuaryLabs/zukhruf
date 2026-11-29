/**
 * Runs `body`, then `cleanup`, as `await using` runs a scope and then its
 * disposal. When both fail with two errors, it rejects with a
 * `SuppressedError` of the failure of `cleanup` over the failure of `body`,
 * with `message`. When both fail with one error, it rejects with that error:
 * `await using` would suppress it under itself (ADR 0012).
 */
export async function cleanUpAfter(
  body: () => Promise<void> | void,
  cleanup: () => Promise<void>,
  message: string,
): Promise<void> {
  try {
    await body();
  } catch (failure) {
    return cleanUpAfterFailure(failure, cleanup, message);
  }
  await cleanup();
}

/**
 * Runs `cleanup` after `failure`, and rejects with `failure`. When `cleanup`
 * fails with another error, it rejects with a `SuppressedError` of that
 * error over `failure`, with `message`. When `cleanup` fails with `failure`
 * itself, it rejects with `failure`, not with the error suppressed under
 * itself (ADR 0012).
 */
export async function cleanUpAfterFailure(
  failure: unknown,
  cleanup: () => Promise<void>,
  message: string,
): Promise<never> {
  try {
    await cleanup();
  } catch (cleanupFailure) {
    if (cleanupFailure === failure) {
      throw failure;
    }
    throw new SuppressedError(cleanupFailure, failure, message);
  }
  throw failure;
}
