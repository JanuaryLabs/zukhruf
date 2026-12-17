import { type Collection, UnknownDocumentError } from '@zukhruf/embeddings';

import type { Vectors } from '../src/index.ts';
import {
  type Article,
  type EvalSet,
  type Label,
  readArticles,
  readMetadata,
  readSet,
} from './answer-key.ts';
import { SetCache, type Text, keywordText } from './cache.ts';
import type { EvalProfile } from './profiles.ts';
import type { StreamArticle } from './runs.ts';
import type { Candidate } from './teaching.ts';

const DAY_MS = 86_400_000;

// The vectors and the texts that a run of the design reads.
export interface Corpus {
  readonly vectors: Vectors;
  // The text that the keywords are matched in.
  text(id: string): string;
}

// A labelled set with its texts and its vectors, ready for a run.
export class LoadedSet implements Corpus, Disposable {
  readonly set: EvalSet;
  readonly texts: ReadonlyMap<string, Text>;
  readonly collection: Collection;
  readonly #dispose: () => void;

  // labels: labels made in memory, in the order of the articles, in place of
  // the label files of the set. A smoke test uses them, so the label files are
  // never read.
  constructor(
    name: string,
    labels?: readonly Readonly<Record<string, Label>>[],
  ) {
    this.set =
      labels === undefined
        ? readSet(name)
        : {
            name,
            metadata: readMetadata(name),
            articles: readArticles(name),
            labels,
          };
    const cache = new SetCache(name);
    this.texts = cache.texts();
    const { database, collection } = cache.open();
    this.collection = collection;
    this.#dispose = () => database.close();
  }

  get articles(): readonly Article[] {
    return this.set.articles;
  }

  get vectors(): Vectors {
    return this.collection;
  }

  text(id: string): string {
    const text = this.texts.get(id);
    if (text === undefined)
      throw new Error(`The cache has no text of ${id}. Seed the cache.`);
    return keywordText(text);
  }

  labelsFor(profile: string): (Label | undefined)[] {
    return this.set.labels.map((labels) => labels[profile]);
  }

  // The label of each article by its id.
  labelsById(profile: string): Map<string, Label | undefined> {
    const labels = this.labelsFor(profile);
    return new Map(this.articles.map(({ id }, index) => [id, labels[index]]));
  }

  // The teaching window of a slice: the articles published in its first 14
  // days (round 6, selection-rule.json "streams").
  teachingWindow(): boolean[] {
    const start = this.set.metadata.sliceStart;
    if (start === undefined)
      throw new Error(`${this.set.name} is not a slice of the feed.`);
    const cut = Date.parse(start) + 14 * DAY_MS;
    return this.articles.map(({ publishedAt }) => publishedAt.getTime() < cut);
  }

  // The articles as a teaching pool for one profile, in the order of their
  // queue numbers.
  candidates(
    profile: EvalProfile,
    descriptionVector: readonly number[],
    include: (index: number) => boolean = () => true,
  ): Candidate[] {
    const similarities = this.#similarities(descriptionVector);
    const narrow = this.#matches(profile.narrow);
    const labels = this.labelsFor(profile.id);
    return this.articles.flatMap(({ id }, index) =>
      include(index)
        ? [
            {
              id,
              similarity: similarities[index] ?? Number.NaN,
              match: narrow[index] ?? false,
              label: labels[index],
            },
          ]
        : [],
    );
  }

  // The articles as a stream for one profile.
  stream(
    profile: EvalProfile,
    include: (index: number) => boolean = () => true,
  ): [StreamArticle, ...StreamArticle[]] {
    const narrow = this.#matches(profile.narrow);
    const broad = this.#matches(profile.broad);
    const labels = this.labelsFor(profile.id);
    const [first, ...rest] = this.articles.flatMap((article, index) =>
      include(index)
        ? [
            {
              ...article,
              text: this.text(article.id),
              label: labels[index],
              narrow: narrow[index] ?? false,
              broad: broad[index] ?? false,
            },
          ]
        : [],
    );
    if (first === undefined) throw new Error(`${this.set.name} has no stream.`);
    return [first, ...rest];
  }

  [Symbol.dispose](): void {
    this.#dispose();
  }

  #matches(keyword: RegExp): boolean[] {
    return this.articles.map(({ id }) => this.text(id).search(keyword) !== -1);
  }

  // The similarity of the description to each article, in the order of the
  // articles, through the query of the collection.
  #similarities(descriptionVector: readonly number[]): number[] {
    const times = this.articles.map(({ publishedAt }) => publishedAt.getTime());
    const similarities = new Map(
      this.collection
        .query(descriptionVector, {
          from: new Date(Math.min(...times)),
          to: new Date(Math.max(...times)),
        })
        .map(({ id, similarity }) => [id, similarity]),
    );
    return this.articles.map(({ id }) => similarities.get(id) ?? Number.NaN);
  }
}

// A stream set and a teaching pool of other sets as one corpus: a query reads
// the collection of the stream set, and a fetch or a text finds each id in the
// first set that holds it. The exam teaches from the pool and decides on the
// stream set.
export class PooledSets implements Corpus {
  readonly streamSet: LoadedSet;
  readonly pool: readonly LoadedSet[];
  readonly vectors: Vectors;

  constructor(streamSet: LoadedSet, pool: readonly LoadedSet[]) {
    this.streamSet = streamSet;
    this.pool = pool;
    this.vectors = {
      query: (vector, range) => streamSet.collection.query(vector, range),
      fetch: (ids) => new Map(ids.map((id) => [id, this.#fetch(id)])),
    };
  }

  text(id: string): string {
    return (
      [this.streamSet, ...this.pool]
        .find(({ texts }) => texts.has(id))
        ?.text(id) ?? ''
    );
  }

  // The articles of the pool as a teaching pool for one profile, in the order
  // of the sets and then of their queue numbers.
  candidates(
    profile: EvalProfile,
    descriptionVector: readonly number[],
  ): Candidate[] {
    return this.pool.flatMap((set) =>
      set.candidates(profile, descriptionVector),
    );
  }

  #fetch(id: string): ArrayLike<number> {
    for (const { collection } of [this.streamSet, ...this.pool]) {
      try {
        return collection.fetch([id]).get(id) ?? [];
      } catch (error) {
        if (!(error instanceof UnknownDocumentError)) throw error;
      }
    }
    throw new UnknownDocumentError(id);
  }
}
