import type {
  Experimental_DecisionModelV4 as DecisionModel,
  Experimental_DecisionModelV4CallOptions as DecisionModelCallOptions,
  Experimental_DecisionModelV4Result as DecisionModelResult,
} from '@ai-sdk/provider';

import type { DecisionModelMiddleware } from './decision.ts';
import { canonicalJson } from './key.ts';

// One call that waits for the window to close. Its promise settles once.
type Caller = {
  readonly params: DecisionModelCallOptions;
  readonly doDecide: () => PromiseLike<DecisionModelResult>;
  readonly resolve: (result: DecisionModelResult) => void;
  readonly reject: (reason: unknown) => void;
};

// The calls of one window to one model about one state with equal options.
// The signal of the merged call aborts when every caller has aborted.
type Group = {
  readonly model: DecisionModel;
  readonly callers: Caller[];
  readonly abort: AbortController;
};

const aborted = ({ params }: Caller) => params.abortSignal?.aborted === true;

/**
 * Request coalescing, the pattern of Facebook's DataLoader: the calls that
 * reach the middleware in one turn of the event loop, about the same text and
 * with equal options, go to the model as one call with all their questions.
 * Each caller gets only its own answers. A decision model such as TypeSafe
 * System One answers all the questions of a call in one pass over the state,
 * so the scorers of several interests ask about one article for the cost of
 * about one question (docs/adr/0013; relevance-filtering ADR 0008).
 *
 * A call goes to the model unchanged, with its own signal, when it is alone in
 * its window, when its state holds a part that is not text, or when its other
 * options differ from those of every other call. Calls to two models never
 * merge, even through one middleware.
 */
export function decisionCoalescingMiddleware(): DecisionModelMiddleware {
  // The open window: the calls that wait, by their model, then by their state
  // and options.
  const window = new Map<DecisionModel, Map<string, Group>>();

  // The group of the open window for the model and the key. The first call of
  // a window opens it, and the next macrotask sends its groups.
  //
  // The window closes on setImmediate. experimental_decide of ai 7 awaits only
  // promises that settle in microtasks before it calls doDecide (the onStart
  // callbacks, the preparation of a text state, the retry wrapper), and so
  // does a wrapped model before its middleware, so the calls of several
  // scorers that start together with Promise.all all reach the middleware
  // before the next macrotask. A probe on ai 7.0.154 with four calls in
  // Promise.all saw all four before the first setImmediate.
  const group = (model: DecisionModel, key: string): Group => {
    if (window.size === 0)
      setImmediate(() => {
        const groups = [...window.values()].flatMap((byKey) => [
          ...byKey.values(),
        ]);
        window.clear();
        for (const open of groups) send(open);
      });
    const byKey = window.get(model) ?? new Map<string, Group>();
    window.set(model, byKey);
    const open = byKey.get(key) ?? {
      model,
      callers: [],
      abort: new AbortController(),
    };
    byKey.set(key, open);
    return open;
  };

  return {
    specificationVersion: 'v4',
    wrapDecide({ doDecide, params, model }) {
      if (params.state.some((part) => part.type !== 'text')) return doDecide();
      const { state, maxOutputTokens, reasoning, headers, providerOptions } =
        params;
      const key = canonicalJson({
        state,
        maxOutputTokens,
        reasoning,
        headers,
        providerOptions,
      });
      return new Promise((resolve, reject) => {
        const { abortSignal } = params;
        abortSignal?.throwIfAborted();
        const open = group(model, key);
        // Removes the abort listener when the call settles.
        const listening = new AbortController();
        const caller: Caller = {
          params,
          doDecide,
          resolve: (result) => {
            listening.abort();
            resolve(result);
          },
          reject: (reason) => {
            listening.abort();
            reject(reason);
          },
        };
        // A caller that aborts rejects at once with its reason.
        abortSignal?.addEventListener(
          'abort',
          () => {
            caller.reject(abortSignal.reason);
            if (open.callers.every(aborted))
              open.abort.abort(abortSignal.reason);
          },
          { once: true, signal: listening.signal },
        );
        open.callers.push(caller);
      });
    },
  };
}

function send({ model, callers: all, abort }: Group): void {
  const callers = all.filter((caller) => !aborted(caller));
  const [first] = callers;
  if (first === undefined) return;
  if (callers.length === 1) {
    Promise.try(first.doDecide).then(first.resolve, first.reject);
    return;
  }
  // The ids of the merged call start with the index of their caller, so two
  // callers' ids never collide.
  const merged = (index: number, id: string) => `${index}.${id}`;
  Promise.try(() =>
    model.doDecide({
      ...first.params,
      abortSignal: abort.signal,
      questions: Object.fromEntries(
        callers.flatMap(({ params }, index) =>
          Object.entries(params.questions).map(([id, question]) => [
            merged(index, id),
            question,
          ]),
        ),
      ),
    }),
  ).then(
    ({ answers, usage, ...result }) => {
      for (const [index, { params, resolve }] of callers.entries())
        resolve({
          ...result,
          answers: Object.fromEntries(
            Object.keys(params.questions).flatMap((id) => {
              const answer = answers[merged(index, id)];
              return answer === undefined ? [] : [[id, answer]];
            }),
          ),
          // The model used these tokens once for all the callers. Only the
          // first caller reports them, so a sum over the callers equals the
          // real usage.
          ...(index === 0 && { usage }),
        });
    },
    (error: unknown) => {
      for (const { reject } of callers) reject(error);
    },
  );
}
