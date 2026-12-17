import type { DatabaseSync } from 'node:sqlite';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { Collection, type CollectionOptions } from '@zukhruf/embeddings';
import { open } from '@zukhruf/sqlite-open';

import { DAY_MS } from '../../src/day.ts';
import type { Design } from '../../src/index.ts';
import { type PairFeature, pairFeatures } from '../../src/pair-score.ts';
import { vectorCache } from '../embedding-model.ts';
import { feed, reportsOf } from '../feed.ts';
import type { Partition } from '../metrics/contingency.ts';
import { analysedAsFed } from './analysed.ts';
import type { Fold } from './folds.ts';

export type TrainingPair = {
  // The pair features, in the order of the features of the candidate.
  readonly features: readonly number[];
  // 1 when the answer key puts the two reports in one event.
  readonly label: number;
};

// The reports of one fold and their vectors, in a database of their own, so
// a shortlist holds only reports of the fold. The vectors are copies of the
// rows of the vector caches of the design for the sets of the fold
// (embedding-model.ts vectorCache), which the fit fills first. The model embeds
// nothing then: each lead of the fold is in the copy.
export class Stream {
  readonly fold: Fold;
  readonly #database: DatabaseSync;
  readonly #vectors: Collection;

  private constructor(fold: Fold, database: DatabaseSync, vectors: Collection) {
    this.fold = fold;
    this.#database = database;
    this.#vectors = vectors;
  }

  static open(
    fold: Fold,
    sets: readonly string[],
    design: Pick<Design, 'embeddingModel' | 'lead' | 'vectorText'>,
    model: CollectionOptions['model'],
  ): Stream {
    const database = open(':memory:');
    const vectors = new Collection(new SqliteDatabase(database), { model });
    // Every call of a collection provisions its documents first, so the copy
    // below has a table to fill.
    vectors.count();
    const ids = JSON.stringify(fold.rows.map((row) => row.id));
    for (const set of sets) {
      database
        .prepare('ATTACH DATABASE ? AS "cache"')
        .run(vectorCache(design, set));
      database
        .prepare(
          `INSERT INTO "embedding_document" ("id", "published_at", "vector")
          SELECT "id", "published_at", "vector" FROM "cache"."embedding_document"
          WHERE "id" IN (SELECT "value" FROM json_each(?))`,
        )
        .run(ids);
      database.exec('DETACH DATABASE "cache"');
    }
    return new Stream(fold, database, vectors);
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
    const reports = analysedAsFed(
      reportsOf(this.fold.rows, this.fold.texts),
      design,
    );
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
          reports.get(id)!,
          reports.get(neighbour.id)!,
        );
        pairs.push({
          features: features.map((feature) => values[feature]),
          label: Number(eventOf.get(id) === eventOf.get(neighbour.id)),
        });
      }
    return pairs;
  }

  // The events that the detector gives the reports of the fold with the
  // design, fed as a host feeds it.
  async run(design: Design): Promise<Partition> {
    return (await feed(this.fold.rows, this.fold.texts, this.#vectors, design))
      .eventOf;
  }

  [Symbol.dispose](): void {
    this.#database.close();
  }
}
