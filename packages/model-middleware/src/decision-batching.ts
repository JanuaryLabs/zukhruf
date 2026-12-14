import type {
  Experimental_DecisionModelV4 as DecisionModel,
  Experimental_DecisionModelV4CallOptions as DecisionModelCallOptions,
  Experimental_DecisionModelV4Result as DecisionModelResult,
} from '@ai-sdk/provider';

import { type SendBatch, requestBatching } from './batching.ts';
import type { DecisionModelMiddleware } from './decision.ts';
import { canonicalJson } from './key.ts';

/**
 * Request batching, the pattern of Facebook's DataLoader: the calls that
 * reach the middleware in one turn of the event loop, about the same text and
 * with equal options, go to the model as one call with all their questions.
 * Each caller gets only its own answers. A decision model such as TypeSafe
 * System One answers all the questions of a call in one pass over the state,
 * so the scorers of several interests ask about one article for the cost of
 * about one question (docs/adr/0013, docs/adr/0016; relevance-filtering ADR
 * 0008).
 *
 * A call goes to the model unchanged, with its own signal, when it is alone in
 * its window, when its state holds a part that is not text, or when its other
 * options differ from those of every other call. Calls to two models never
 * merge, even through one middleware.
 */
export function decisionBatchingMiddleware(): DecisionModelMiddleware {
  const load = requestBatching(send);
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
      return load(model, key, {
        request: params,
        signal: params.abortSignal,
        alone: doDecide,
      });
    },
  };
}

const send: SendBatch<
  DecisionModel,
  DecisionModelCallOptions,
  DecisionModelResult
> = async (model, requests, abortSignal) => {
  // The ids of the merged call start with the index of their caller, so two
  // callers' ids never collide.
  const merged = (index: number, id: string) => `${index}.${id}`;
  const { answers, usage, ...result } = await model.doDecide({
    ...requests[0],
    abortSignal,
    questions: Object.fromEntries(
      requests.flatMap(({ questions }, index) =>
        Object.entries(questions).map(([id, question]) => [
          merged(index, id),
          question,
        ]),
      ),
    ),
  });
  return ({ questions }, index) => ({
    ...result,
    answers: Object.fromEntries(
      Object.keys(questions).flatMap((id) => {
        const answer = answers[merged(index, id)];
        return answer === undefined ? [] : [[id, answer]];
      }),
    ),
    // The model used these tokens once for all the callers. Only the first
    // caller reports them, so a sum over the callers equals the real usage.
    ...(index === 0 && { usage }),
  });
};
