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
  await cleanup();
}
