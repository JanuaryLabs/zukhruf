import pMemoize from 'p-memoize';

import type { MTEBModels } from '../abstasks/abstask.ts';
import type { AbsTaskRetrieval } from '../abstasks/retrieval.ts';
import { withoutFirstResult } from '../evaluators/retrieval-metrics.ts';
import type {
  SearchOptions,
  SearchProtocol,
} from '../models/models-protocols.ts';
import { searchModelOf } from '../models/search-wrappers.ts';
import type { QueryRow } from '../types/encoder-io.ts';
import {
  type RetrievalSplitOptions,
  loadRetrievalSplit,
} from './retrieval-split.ts';

export type RetrievalProviderOptions = RetrievalSplitOptions & {
  readonly task: AbsTaskRetrieval;
  // Called once, at the first call of the provider.
  readonly model: () => MTEBModels | Promise<MTEBModels>;
};

// What promptfoo gives each call: the vars of the test.
export type RetrievalCallContext = {
  readonly vars: Readonly<Record<string, unknown>>;
};

// promptfoo's ProviderResponse, as far as the provider fills it.
export type RetrievalProviderResponse = { readonly output: string };

type Searcher = {
  readonly model: SearchProtocol;
  readonly queries: ReadonlyMap<string, QueryRow>;
  readonly options: SearchOptions;
};

// A promptfoo provider that answers each test with the ranked list of one
// query of a retrieval task, as JSON [{ "id", "score" }] with the exact
// scores. promptfoo constructs the class that `of` gives once per provider
// entry, and calls callApi for each test: the first call loads the task's
// data and the model and indexes the corpus, and every call searches that
// index for the query whose id is vars.queryId. The list holds the topK
// documents of the task, without the query's own id when the task sets
// ignoreIdenticalIds, and without its best document when the task sets
// skipFirstResult, as MTEB's evaluation drops them.
export class RetrievalProvider {
  readonly #id: string;
  readonly #options: RetrievalProviderOptions;
  // The index of the first call; p-memoize forgets a failed one.
  readonly #searcher: () => Promise<Searcher>;

  constructor(
    options: RetrievalProviderOptions,
    providerOptions: { readonly id?: string } = {},
  ) {
    this.#options = options;
    this.#id = providerOptions.id ?? `mteb:${options.task.metadata.name}`;
    this.#searcher = pMemoize(() => this.#index());
  }

  // The class that a promptfoo provider file gives as its default export.
  static of(
    options: RetrievalProviderOptions,
  ): new (providerOptions?: { readonly id?: string }) => RetrievalProvider {
    return class extends RetrievalProvider {
      constructor(providerOptions: { readonly id?: string } = {}) {
        super(options, providerOptions);
      }
    };
  }

  id(): string {
    return this.#id;
  }

  async callApi(
    _prompt: string,
    context?: RetrievalCallContext,
  ): Promise<RetrievalProviderResponse> {
    const queryId = context?.vars['queryId'];
    if (typeof queryId !== 'string')
      throw new TypeError(
        `vars.queryId is the id of a query of the task, not ${JSON.stringify(queryId)}`,
      );
    const searcher = await this.#searcher();
    const query = searcher.queries.get(queryId);
    if (query === undefined)
      throw new Error(
        `The task ${this.#options.task.metadata.name} has no query ${queryId}.`,
      );
    const results = await searcher.model.search([query], searcher.options);
    const { task } = this.#options;
    let scores: ReadonlyMap<string, number> = new Map(results.get(queryId));
    if (task.ignoreIdenticalIds)
      scores = new Map([...scores].filter(([id]) => id !== queryId));
    if (task.skipFirstResult) scores = withoutFirstResult(scores);
    return {
      output: JSON.stringify([...scores].map(([id, score]) => ({ id, score }))),
    };
  }

  async #index(): Promise<Searcher> {
    const { task } = this.#options;
    const [{ split, subset, data }, loaded] = await Promise.all([
      loadRetrievalSplit(task, this.#options),
      this.#options.model(),
    ]);
    const model = searchModelOf(loaded);
    const location = {
      taskMetadata: task.metadata,
      hfSplit: split,
      hfSubset: subset,
      encodeKwargs: {},
    };
    await model.index(data.corpus, location);
    return {
      model,
      queries: new Map(data.queries.map((query) => [query.id, query])),
      options: { ...location, topK: task.topK, topRanked: data.topRanked },
    };
  }
}
