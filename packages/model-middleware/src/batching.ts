import DataLoader from 'dataloader';

import { untilAborted } from '@zukhruf/async';

/**
 * One call that waits in a batch: what the merged call needs of it, its own
 * signal, and how it goes to the model when it is the only live call of its
 * batch.
 */
export type BatchedCall<Request, Response> = {
  readonly request: Request;
  readonly signal: AbortSignal | undefined;
  readonly alone: () => PromiseLike<Response>;
};

/**
 * Sends the requests of the live calls of one batch to the model as one call,
 * with a signal that aborts when every caller has aborted. It resolves to the
 * split of the merged response: the response of each request, by its index.
 */
export type SendBatch<Model, Request, Response> = (
  model: Model,
  requests: readonly [Request, Request, ...Request[]],
  signal: AbortSignal,
) => Promise<(request: Request, index: number) => Response>;

/**
 * Request batching, the pattern of Facebook's DataLoader, on npm `dataloader`
 * (docs/adr/0016). The calls to one model with one key that arrive before the
 * next macrotask form one batch, and `send` gets them as one call. Each model
 * and key has a batch of its own, so a batch settles on its own time.
 *
 * dataloader has no signal. Each caller leaves on its own signal: it rejects at
 * once with its reason, and its request leaves the batch if the batch has not
 * gone yet. The merged call aborts only when every caller has aborted.
 */
export function requestBatching<Model, Request, Response>(
  send: SendBatch<Model, Request, Response>,
): (
  model: Model,
  key: string,
  call: BatchedCall<Request, Response>,
) => Promise<Response> {
  // The loaders of the open window, by their model, then by their key. A
  // loader leaves when its batch goes, so a later call opens the next window.
  type Loader = DataLoader<BatchedCall<Request, Response>, Response>;
  const open = new Map<Model, Map<string, Loader>>();

  const loader = (model: Model, key: string) => {
    const byKey = open.get(model) ?? new Map<string, Loader>();
    open.set(model, byKey);
    const existing = byKey.get(key);
    if (existing !== undefined) return existing;
    const created: Loader = new DataLoader((calls) => dispatch(model, calls), {
      // Two equal calls are two calls: each caller gets its own response.
      cache: false,
      // The window closes on setImmediate. experimental_decide of ai 7 awaits
      // only promises that settle in microtasks before it calls the model
      // (the onStart callbacks, the preparation of a text state, the retry
      // wrapper), and so does a wrapped model before its middleware, so the
      // calls that start together with Promise.all all arrive before the
      // next macrotask. A probe on ai 7.0.154 with four calls in Promise.all
      // saw all four before the first setImmediate.
      batchScheduleFn: (go) => {
        setImmediate(() => {
          byKey.delete(key);
          if (byKey.size === 0) open.delete(model);
          go();
        });
      },
    });
    byKey.set(key, created);
    return created;
  };

  // The batch function of dataloader: one value or Error for each call, in
  // order. dataloader resolves any value that is not an Error, so the slot of
  // a caller that left is an Error; nobody reads it, as the caller rejected
  // through its own signal.
  const dispatch = async (
    model: Model,
    calls: readonly BatchedCall<Request, Response>[],
  ): Promise<(Response | Error)[]> => {
    const left = new Error('The caller left the batch.');
    const live = calls.filter(({ signal }) => signal?.aborted !== true);
    const [first, second, ...rest] = live;
    if (first === undefined) return calls.map(() => left);
    if (second === undefined) {
      const response = await first.alone();
      return calls.map((call) => (call === first ? response : left));
    }
    const merged = new AbortController();
    // Removes the listeners when the merged call settles.
    const settled = new AbortController();
    for (const { signal } of live)
      signal?.addEventListener(
        'abort',
        () => {
          if (live.every((call) => call.signal?.aborted === true))
            merged.abort(signal.reason);
        },
        { once: true, signal: settled.signal },
      );
    try {
      const split = await send(
        model,
        [first.request, second.request, ...rest.map(({ request }) => request)],
        merged.signal,
      );
      const responses = new Map(
        live.map((call, index) => [call, split(call.request, index)]),
      );
      return calls.map((call) => responses.get(call) ?? left);
    } finally {
      settled.abort();
    }
  };

  // A signal that aborted before the call rejects it too: its slot leaves the
  // batch, and a batch with no live call sends nothing.
  return (model, key, call) =>
    untilAborted(loader(model, key).load(call), call.signal);
}
