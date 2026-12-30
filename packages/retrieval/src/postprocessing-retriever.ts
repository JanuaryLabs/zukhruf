import type { Passage } from './passage.ts';
import type { Postprocessor } from './postprocessor.ts';
import { type QueryType, needOf } from './query-bundle.ts';
import { RankWindow } from './rank-window.ts';
import type { RankedPassage } from './ranked-passage.ts';
import type { RetrievalResult } from './retrieval-result.ts';
import type { RetrieveOptions } from './retrieve-options.ts';
import type { Retriever } from './retriever.ts';
import {
  type UnavailableErrorClass,
  unavailableOf,
} from './unavailable-error.ts';
import { untilSettled } from './until-settled.ts';

/**
 * Runs its postprocessors, in order, on the result of its retriever, as
 * LangChain's `ContextualCompressionRetriever` runs its compressor and
 * LlamaIndex runs its `node_postprocessors` (ADR 0008). The retriever gets
 * the query unchanged, and the options of the call with the rank window as
 * their `topK`, as Elasticsearch's `diversify` retriever asks its child for
 * `rank_window_size` documents (ADR 0023): with a window, a postprocessor
 * that picks, such as `MaximalMarginalRelevance`, picks from more passages
 * than the call gives. Each postprocessor gets the list of the one before
 * it, the information need (`query` of the bundle, ADR 0013) and the abort
 * signal of the call. It gives the item of its retriever: scored passages
 * over a scored retriever, an order only over a retriever of order only, and
 * each postprocessor takes that kind (#5400). Each postprocessor takes the
 * passage type of the retriever, so `ContextWindow` goes only over a
 * retriever of stored passages (ADR 0015). The call gives the first `topK`
 * passages of the last postprocessor (ADR 0006), and a window smaller than
 * that `topK` is a `RangeError` before the retriever is called. A
 * postprocessor that drops passages inside the window, such as a `Collapse`
 * or a host's screen, can leave fewer than the `topK`, and the call then
 * gives that short list, as OpenSearch's collapse processor gives fewer than
 * `size` hits. A wider `rankWindowSize` reads past the dropped passages, as
 * OpenSearch's `oversample` does; for N groups of stored passages, collapse
 * in the engine retriever (ADR 0028). A `topK` of 0 gives no passages and
 * calls neither the retriever nor a postprocessor (ADR 0023). The failures
 * of the retriever pass up unchanged (ADR 0014). When the caller aborts, the
 * call rejects with the signal's reason once the retriever or the
 * postprocessor that runs has settled, and no postprocessor starts after it
 * (ADR 0029).
 */
export class PostprocessingRetriever<
  in Q extends QueryType = QueryType,
  // `in out P`: a filter puts P in a parameter as well, so TypeScript cannot
  // measure its variance and compares two composites by structure, where a
  // method checks its parameters both ways (ADR 0015).
  in out P extends Passage = Passage,
  // `in out I`: each postprocessor takes I and gives it back.
  in out I extends RankedPassage<P> = RankedPassage<P>,
> implements Retriever<Q, P, I> {
  readonly unavailable: readonly UnavailableErrorClass[];
  readonly #retriever: Retriever<Q, P, I>;
  readonly #postprocessors: readonly Postprocessor<P, I>[];
  readonly #window: RankWindow;

  constructor(
    options:
      | {
          readonly retriever: Retriever<Q, P, I>;
          // `NoInfer`: P and I come from the retriever only. A postprocessor
          // of the package is generic in its method, so it takes them from
          // there (ADR 0015).
          readonly postprocessors: readonly Postprocessor<
            NoInfer<P>,
            NoInfer<I>
          >[];
          /** No window: the retriever gets the `topK` of the call. */
          readonly rankWindowSize?: never;
        }
      | {
          readonly retriever: Retriever<Q, P, I>;
          /** They run on the window, before the cut to the `topK` of the call: at least one. */
          readonly postprocessors: readonly [
            Postprocessor<NoInfer<P>, NoInfer<I>>,
            ...Postprocessor<NoInfer<P>, NoInfer<I>>[],
          ];
          /**
           * How many passages the retriever gives to the postprocessors. A
           * positive integer, at least the `topK` of the call, as
           * Elasticsearch's `rank_window_size` is at least `size` (ADR 0023).
           */
          readonly rankWindowSize: number;
        },
  ) {
    this.#retriever = options.retriever;
    this.unavailable = [
      ...unavailableOf(
        'The retriever of a PostprocessingRetriever',
        options.retriever,
      ),
      ...options.postprocessors.flatMap((postprocessor, index) =>
        unavailableOf(
          `The postprocessor ${index + 1} of a PostprocessingRetriever`,
          postprocessor,
        ),
      ),
    ];
    this.#postprocessors = options.postprocessors;
    this.#window = new RankWindow(options.rankWindowSize);
  }

  async retrieve(
    query: Q,
    options: RetrieveOptions<P> = {},
  ): Promise<RetrievalResult<P, I>> {
    const call = this.#window.forCall(options.topK);
    const { signal } = options;
    signal?.throwIfAborted();
    if (call === undefined) return { passages: [], failures: new Map() };
    return untilSettled(
      this.#postprocess(query, { ...options, topK: call.window }, call.topK),
      signal,
    );
  }

  async #postprocess(
    query: Q,
    options: RetrieveOptions<P>,
    topK: number,
  ): Promise<RetrievalResult<P, I>> {
    const signal =
      options.signal === undefined ? {} : { signal: options.signal };
    const result = await this.#retriever.retrieve(query, options);
    let passages: readonly I[] = result.passages;
    const need = needOf(query);
    for (const postprocessor of this.#postprocessors) {
      // A retriever or postprocessor that ignored the signal must not start
      // the next postprocessor, model calls included.
      options.signal?.throwIfAborted();
      passages = await postprocessor.postprocess(passages, need, signal);
    }
    return { passages: passages.slice(0, topK), failures: result.failures };
  }
}
