import { wrapEmbeddingModel } from 'ai';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import {
  Collection,
  type CollectionOptions,
  UnknownDocumentError,
} from '@zukhruf/embeddings';
import {
  ModelCacheStore,
  embeddingCacheMiddleware,
} from '@zukhruf/model-middleware';
import { open } from '@zukhruf/sqlite-open';

import { DAY_MS } from '../../src/day.ts';
import type { Design } from '../../src/index.ts';
import { type PairFeature, pairFeatures } from '../../src/pair-score.ts';
import { vectorCache } from '../embedding-model.ts';
import { Corpus } from '../feed.ts';
import type { Partition } from '../metrics/contingency.ts';
import { lookUp } from '../present.ts';
import { analysedAsFed } from './analysed.ts';
import type { Fold } from './folds.ts';

export type TrainingPair = {
  // The pair features, in the order of the features of the candidate.
  readonly features: readonly number[];
  // 1 when the answer key puts the two reports in one event.
  readonly label: number;
};

// The reports of one fold, before their vectors are copied from the vector
// caches of the design for the sets of the fold (embedding-model.ts
// vectorCache), which the fit fills first.
export class Stream {
  readonly #fold: Fold;
  readonly #corpus: Corpus;
  readonly #model: CollectionOptions['model'];
  readonly #caches: readonly string[];

  constructor(
    fold: Fold,
    design: Pick<Design, 'embeddingModel' | 'lead' | 'vectorText'>,
    model: CollectionOptions['model'],
  ) {
    this.#fold = fold;
    this.#corpus = new Corpus(fold.rows, fold.texts);
    this.#model = model;
    this.#caches = fold.sets.map((set) => vectorCache(design, set));
  }

  // Copies the vector of each report of the fold that a vector cache holds,
  // with its publish day, into a database of the fold. A cache holds no
  // vector of a report of another set, or of a report with no lead. The
  // collection of the fold embeds a text through the embedding cache of each
  // vector cache (the table model_cache of @zukhruf/embeddings), so a run of
  // the detector calls the model only for a lead text that no vector cache
  // holds. The vector caches stay open until the filled stream is disposed.
  async fill(): Promise<FilledStream> {
    using stack = new DisposableStack();
    const caches = this.#caches.map(
      (path) => new SqliteDatabase(stack.use(open(path))),
    );
    const vectors = new Collection(
      new SqliteDatabase(stack.use(open(':memory:'))),
      {
        model: wrapEmbeddingModel({
          model: this.#model,
          middleware: caches.map((cache) =>
            embeddingCacheMiddleware({
              store: new ModelCacheStore(cache, { table: 'model_cache' }),
            }),
          ),
        }),
      },
    );
    for (const cacheDatabase of caches) {
      const cache = new Collection(cacheDatabase, { model: this.#model });
      await vectors.upsert(
        this.#corpus.reports.flatMap(({ id, publishedAt }) => {
          try {
            return [
              {
                id,
                vector: lookUp(cache.fetch([id]), id),
                publishedAt: new Date(
                  Math.floor(publishedAt.getTime() / DAY_MS) * DAY_MS,
                ),
              },
            ];
          } catch (error) {
            if (error instanceof UnknownDocumentError) return [];
            throw error;
          }
        }),
      );
    }
    return new FilledStream(this.#fold, this.#corpus, stack.move(), vectors);
  }
}

// The reports of one fold and their vectors, in a database of their own, so
// a shortlist holds only reports of the fold. Stream.fill gives it.
export class FilledStream {
  readonly fold: Fold;
  readonly #corpus: Corpus;
  // The database of the fold and the vector caches.
  readonly #databases: DisposableStack;
  readonly #vectors: Collection;

  constructor(
    fold: Fold,
    corpus: Corpus,
    databases: DisposableStack,
    vectors: Collection,
  ) {
    this.fold = fold;
    this.#corpus = corpus;
    this.#databases = databases;
    this.#vectors = vectors;
  }

  // The batch shortlist pairs: for each report with a lead, its nearest
  // shortlistSize reports with a lead within windowDays, from the neighbour
  // graph of the fold. Each pair once. The reports are read as the detector
  // reads them when the fold is fed to it.
  trainingPairs(
    design: Pick<
      Design,
      'lead' | 'vectorText' | 'shortlistSize' | 'windowDays'
    >,
    features: readonly PairFeature[],
  ): TrainingPair[] {
    const reports = analysedAsFed(this.#corpus.reports, design);
    const eventOf = new Map(this.fold.rows.map((row) => [row.id, row.event]));
    const days = [...reports.values()].map((report) => report.day);
    const seen = new Set<string>();
    const pairs: TrainingPair[] = [];
    for (const [id, neighbours] of this.#vectors.neighbourGraph({
      from: new Date(Math.min(...days) * DAY_MS),
      to: new Date(Math.max(...days) * DAY_MS),
      k: design.shortlistSize,
      withinDays: design.windowDays,
    }))
      for (const neighbour of neighbours) {
        const key = JSON.stringify([id, neighbour.id].toSorted());
        if (seen.has(key)) continue;
        seen.add(key);
        const values = pairFeatures(
          neighbour.similarity,
          lookUp(reports, id),
          lookUp(reports, neighbour.id),
        );
        pairs.push({
          features: features.map((feature) => values[feature]),
          label: Number(eventOf.get(id) === eventOf.get(neighbour.id)),
        });
      }
    return pairs;
  }

  // The events that the detector gives the reports of the fold with the
  // design, fed as a host feeds it. The detector upserts each lead text into
  // the collection of the fold, whose model reads the vector caches first.
  async run(design: Design): Promise<Partition> {
    return (await this.#corpus.feed(this.#vectors, design)).eventOf;
  }

  [Symbol.dispose](): void {
    this.#databases.dispose();
  }
}
