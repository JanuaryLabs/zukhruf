import { type RerankingModel, rerank } from 'ai';

import { positiveInteger } from './count.ts';
import { modelAnswer } from './model-answer.ts';
import { ModelUnavailableError } from './model-unavailable-error.ts';
import type { Passage } from './passage.ts';
import { type QueryType, needOf, wordedNeed } from './query-bundle.ts';
import { RankWindow } from './rank-window.ts';
import type { RankedPassage } from './ranked-passage.ts';
import type { RetrievalResult } from './retrieval-result.ts';
import type { RetrieveOptions } from './retrieve-options.ts';
import type { Retriever } from './retriever.ts';
import { type ScoreThreshold, scoreThreshold } from './score-threshold.ts';
import type { Rescored } from './scored-passage.ts';
import {
  type UnavailableErrorClass,
  unavailableOf,
} from './unavailable-error.ts';
import { untilSettled } from './until-settled.ts';

/**
 * Reranks the passages of its retriever with a reranking model through the
 * AI SDK's `rerank`, as Elasticsearch's `text_similarity_reranker` retriever
 * reranks a child retriever and LangChain's `ContextualCompressionRetriever`
 * runs a reranker over its base retriever (ADR 0008, #5400). Its retriever
 * gets the query and the options of the call with the rank window as their
 * `topK`, as `text_similarity_reranker` asks its child for
 * `rank_window_size` documents (ADR 0023), and may give an order only; the
 * model gets the text of each passage, the information need (`query` of the
 * bundle, ADR 0013) and `topN`, and without `topN` it ranks every passage.
 * Each passage that the model ranks gets the relevance that the model gives
 * it as its score, higher is better, best first, so it gives scored passages
 * over any retriever. Each item keeps every field its retriever gave, its
 * vector included, and only its score is replaced, as Elasticsearch rescores
 * a hit and LlamaIndex's reranker sets the score on the same node (ADR
 * 0024). A passage that the model leaves out is dropped, and so
 * is one whose relevance is under the `scoreThreshold` (ADR 0019); the call
 * gives the best `topK` of the rest (ADR 0006). A window smaller than the
 * `topK` of the call is a `RangeError` before the retriever or the model is
 * called, and so is an information need that is empty or white space only;
 * a `topK` of 0 gives no passages and calls neither (ADR 0023).
 * A relevance that is not finite is a `TypeError`: the AI SDK passes
 * the model's `relevanceScore` on unchecked (#5700). A failed call of the
 * model is a `ModelUnavailableError` (ADR 0036). An empty list makes no
 * model call, as the AI SDK's `rerank` sends none. The failures of the
 * retriever pass up unchanged (ADR 0014). The retriever and the model get the
 * signal of the call; when it aborts, the call rejects with its reason once
 * the one that runs has settled, and the model is not called after an abort
 * during the search (ADR 0029).
 */
export class RerankRetriever<
  in Q extends QueryType = QueryType,
  // `in out P`: a filter puts P in a parameter as well, so TypeScript cannot
  // measure its variance and compares two composites by structure, where a
  // method checks its parameters both ways (ADR 0015).
  in out P extends Passage = Passage,
  /** The item its retriever gives: each reranked item keeps its fields but its score (ADR 0024). */
  // `out I`: I is only in what the composite gives. Unannotated, the
  // variance of `Rescored<I>` is not measured, so TypeScript compares two
  // composites by structure, where the method `retrieve` checks its
  // parameters both ways, and a host composite widened to a plain one.
  out I extends RankedPassage<P> = RankedPassage<P>,
> implements Retriever<Q, P, Rescored<I>> {
  readonly unavailable: readonly UnavailableErrorClass[];
  readonly #retriever: Retriever<Q, P, I>;
  readonly #model: RerankingModel;
  readonly #topN: number | undefined;
  readonly #threshold: ScoreThreshold;
  readonly #window: RankWindow;

  constructor(options: {
    readonly retriever: Retriever<Q, P, I>;
    readonly model: RerankingModel;
    /**
     * How many passages the retriever gives to the model: the `topK` of the
     * call when absent. A positive integer, at least that `topK`, as
     * Elasticsearch's `rank_window_size` is at least `size` (ADR 0023).
     */
    readonly rankWindowSize?: number;
    /** How many passages the model keeps: every passage when absent. A positive integer. */
    readonly topN?: number;
    /** The least score from the reranking model that a passage keeps: every passage when absent (ADR 0019). */
    readonly scoreThreshold?: number;
  }) {
    const { topN } = options;
    // The AI SDK passes topN to the provider unchecked.
    if (topN !== undefined) positiveInteger('topN', topN);
    this.#threshold = scoreThreshold(options.scoreThreshold);
    this.#window = new RankWindow(options.rankWindowSize);
    this.#retriever = options.retriever;
    this.unavailable = [
      ...unavailableOf('The retriever of a RerankRetriever', options.retriever),
      ModelUnavailableError,
    ];
    this.#model = options.model;
    this.#topN = topN;
  }

  async retrieve(
    query: Q,
    options: RetrieveOptions<P> = {},
  ): Promise<RetrievalResult<P, Rescored<I>>> {
    const call = this.#window.forCall(options.topK);
    const need = wordedNeed(needOf(query));
    const { signal } = options;
    signal?.throwIfAborted();
    if (call === undefined) return { passages: [], failures: new Map() };
    return untilSettled(
      this.#rerank(query, need, { ...options, topK: call.window }, call.topK),
      signal,
    );
  }

  async #rerank(
    query: Q,
    need: string,
    options: RetrieveOptions<P>,
    topK: number,
  ): Promise<RetrievalResult<P, Rescored<I>>> {
    const { passages, failures } = await this.#retriever.retrieve(
      query,
      options,
    );
    // A retriever that ignored the signal must not start the model call.
    options.signal?.throwIfAborted();
    const { ranking } = await modelAnswer(
      rerank({
        model: this.#model,
        documents: passages.map(({ passage }) => passage.text),
        query: need,
        ...(this.#topN === undefined ? {} : { topN: this.#topN }),
        // The AI SDK names the signal `abortSignal`.
        ...(options.signal === undefined
          ? {}
          : { abortSignal: options.signal }),
      }),
    );
    const relevance = new Map(
      ranking.map(({ originalIndex, score }) => [originalIndex, score]),
    );
    const scored = passages.flatMap((item, index): Rescored<I>[] => {
      const score = relevance.get(index);
      if (score === undefined) return [];
      if (!Number.isFinite(score)) {
        throw new TypeError(
          `RerankRetriever reads scores, and the passage ${item.passage.id} has the score ${score}: a score is a finite number`,
        );
      }
      return [{ ...item, score }];
    });
    const reranked = this.#threshold
      .keep(scored)
      .toSorted((a, b) => b.score - a.score)
      .slice(0, topK);
    return { passages: reranked, failures };
  }
}
