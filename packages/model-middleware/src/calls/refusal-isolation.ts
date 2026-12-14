import { APICallError } from '@ai-sdk/provider';

export interface Isolation<R> {
  /** Each call that succeeded, with the index of its first value. */
  readonly accepted: readonly { readonly offset: number; readonly result: R }[];
  /** Each refused value, in the order of the values. */
  readonly rejected: readonly {
    readonly index: number;
    readonly reason: unknown;
  }[];
}

function isRefusal(error: unknown): error is APICallError {
  return APICallError.isInstance(error) && error.statusCode === 400;
}

/**
 * Asks the model for the values `[0, count)` in one call. When a call fails
 * with an HTTP 400, it asks again for each half of that call's values, the
 * first half the larger, down to single values. A value is refused only when
 * a call that holds it alone fails with a 400, with that error as its reason:
 * the 400 of a larger call may come from the call as a whole, such as its
 * size, so it proves no value of it refused. Any other failure rejects the
 * whole run as it is, because it is not a refusal of one value.
 *
 * The halves are settled depth first, so the call that refuses a value alone
 * is the last call that holds it (docs/adr/0020). `embedEach` and
 * `rerankEach` both halve with it.
 */
export async function isolateRefusals<R>({
  count,
  signal,
  ask,
}: {
  count: number;
  signal: AbortSignal | undefined;
  ask: (start: number, end: number) => Promise<R>;
}): Promise<Isolation<R>> {
  const accepted: { offset: number; result: R }[] = [];
  const rejected: { index: number; reason: unknown }[] = [];

  const settle = async (start: number, end: number): Promise<void> => {
    signal?.throwIfAborted();
    try {
      accepted.push({ offset: start, result: await ask(start, end) });
      return;
    } catch (error) {
      if (!isRefusal(error)) throw error;
      if (end - start === 1) {
        rejected.push({ index: start, reason: error });
        return;
      }
    }
    const middle = start + Math.ceil((end - start) / 2);
    await settle(start, middle);
    await settle(middle, end);
  };

  if (count > 0) await settle(0, count);
  return { accepted, rejected };
}
