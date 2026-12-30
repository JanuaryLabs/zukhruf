// A consumer of the built package: it imports the entry point that the
// `types` condition of package.json names, so TypeScript reads the
// declarations in dist, as an installed copy reads them.
// src/published-types.test.ts compiles this file and expects, on each line
// marked `// TS<code>`, exactly that error, and no other error.
import type { PostgresQueryable } from '@zukhruf/sql/postgres';
import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';

import {
  ApproximateSearchUnavailableError,
  Collapse,
  ContextWindow,
  EmbeddingRerankRetriever,
  FieldCollapse,
  type Filter,
  type FilterComparison,
  type Fragment,
  type Fusion,
  FusionRetriever,
  type FusionRetrieverOptions,
  type Grouping,
  type GroupingSql,
  type GroupingSqlOf,
  type Head,
  InnerHits,
  LongContextReorder,
  MaxScore,
  type Metadata,
  MultiQueryRetriever,
  type Passage,
  type PassageStore,
  PostprocessingRetriever,
  type Postprocessor,
  type QueryBundle,
  type QueryType,
  RankFusion,
  type RankedDoc,
  type RankedPassage,
  RerankRetriever,
  type Rescored,
  type RetrievalResult,
  type Retriever,
  ScoreFusion,
  type ScoredPassage,
  type StoredPassage,
  SumScore,
  type UnavailableError,
  type UnavailableErrorClass,
  UngroupRetriever,
  isUnavailableError,
  minMax,
  sum,
} from '../dist/index.js';
import {
  AllWords,
  DropMostFrequent,
  HnswSearch,
  PgvectorEmbeddingRetriever,
  PgvectorExactSearch,
  PgvectorKeywordRetriever,
  PostgresKeywordIndex,
  type PostgresMatch,
  PostgresPassageStore,
  PostgresPassageVectors,
} from '../dist/postgres.js';
import {
  AndMatch,
  CommonTermsMatch,
  MemoryExactSearch,
  OrMatch,
  SqliteBM25Retriever,
  SqliteEmbeddingRetriever,
  SqliteExactSearch,
  type SqliteHits,
  SqliteKeywordIndex,
  type SqliteMatch,
  SqlitePassageStore,
  SqlitePassageVectors,
} from '../dist/sqlite.js';
import {
  ApproximateSearch,
  ContainsAll,
  ContainsAny,
  ExactSearch,
  FreeText,
  SqlServerEmbeddingRetriever,
  SqlServerKeywordIndex,
  SqlServerKeywordRetriever,
  type SqlServerMatch,
  SqlServerPassageStore,
  SqlServerPassageVectors,
} from '../dist/sqlserver.js';

type IssueQueryBundle = QueryBundle & { readonly jql: string };

declare const plain: Retriever;
declare const issues: Retriever<IssueQueryBundle>;

const federation = new FusionRetriever({
  retrievers: { plain: { retriever: plain }, issues: { retriever: issues } },
});
const postprocessed = new PostprocessingRetriever({
  retriever: issues,
  postprocessors: [],
});

// A composite of host retrievers keeps its host query type.
export const fused: FusionRetriever<IssueQueryBundle> = federation;
export const kept: PostprocessingRetriever<IssueQueryBundle> = postprocessed;
// A composite of plain retrievers serves a host query too (contravariance).
export const served: FusionRetriever<IssueQueryBundle> = new FusionRetriever({
  retrievers: { plain: { retriever: plain } },
});

// A rank window needs a postprocessor to run on it: a window with none
// would fetch passages only to cut them. With no window, an empty list
// compiles, as `postprocessed` above. TypeScript names the argument, so the
// mark stays on its line.
// prettier-ignore
export const windowWithoutPostprocessor = new PostprocessingRetriever({ // TS2345
  retriever: plain,
  postprocessors: [],
  rankWindowSize: 50,
});

// A host composite does not widen to a plain one: a string has no jql.
export const widened: FusionRetriever = federation; // TS2322
export const widenedPostprocessing: PostprocessingRetriever = postprocessed; // TS2322
export const widenedPort: Retriever = federation; // TS2322

// The retrievers of a fusion are named, each with its weight: a record of no
// retriever and a name that holds ':', the separator of a nested failure's
// path, do not compile (ADR 0014).
export const weighted = new FusionRetriever({
  retrievers: {
    plain: { retriever: plain },
    issues: { retriever: issues, weight: 2 },
  },
});
export const noRetriever = new FusionRetriever({
  retrievers: {}, // TS2322
});
export const pathName = new FusionRetriever({
  retrievers: {
    plain: { retriever: plain },
    'labels:dailymed': { retriever: plain }, // TS2322
  },
});
// A record typed by string compiles, and the constructor checks it.
declare const dynamic: Readonly<
  Record<string, { readonly retriever: Retriever; readonly weight?: number }>
>;
export const fromConfig = new FusionRetriever({ retrievers: dynamic });

// Each retriever states which errors mean that its source did not answer (ADR
// 0037): a host class with a name of its own, or an abstract family of them.
abstract class SourceError extends Error {
  abstract override readonly name: 'ThrottledError' | 'RefusedError';
}
class ThrottledError extends SourceError {
  override readonly name = 'ThrottledError';
  readonly retryAfter = 5000;
}
declare const retrieve: Retriever['retrieve'];
export const declaring: Retriever = {
  unavailable: [SourceError, ThrottledError],
  retrieve,
};
export const declaringNone: Retriever = { unavailable: [], retrieve };
export const undeclared: Retriever = { retrieve }; // TS2741
// prettier-ignore
export class Forgetful implements Retriever { // TS2420
  readonly retrieve = retrieve;
}
export const forgetfulInFusion = new FusionRetriever({
  // prettier-ignore
  retrievers: { web: { retriever: { retrieve } } }, // TS2322
});
// So do a host's postprocessor and its passage store, which a retriever calls.
declare const postprocess: Postprocessor['postprocess'];
declare const reads: Pick<PassageStore, 'get' | 'neighbours'>;
export const undeclaredScreen: Postprocessor = { postprocess }; // TS2741
export const undeclaredStore: PassageStore = reads; // TS2741
// Too wide: a bug would pass for a source that is down.
export const wideError: Retriever = { unavailable: [Error], retrieve }; // TS2322
export const wideType: Retriever = { unavailable: [TypeError], retrieve }; // TS2322
export const wideDom: Retriever = { unavailable: [DOMException], retrieve }; // TS2322
class LooseError extends Error {
  override name = 'LooseError'; // without readonly, its type is string
}
export const wideName: Retriever = { unavailable: [LooseError], retrieve }; // TS2322
// The errors of the AWS SDK end their names in Exception.
declare class ThrottlingException extends Error {
  override readonly name: 'ThrottlingException';
}
export const awsError: Retriever = {
  unavailable: [ThrottlingException],
  retrieve,
};
// A failure narrows by instanceof to the host's class, and a caught error by
// isUnavailableError.
export const waits = (failure: UnavailableError): number | undefined =>
  failure instanceof ThrottledError ? failure.retryAfter : undefined;
export const caught = (error: unknown): UnavailableError | undefined =>
  isUnavailableError(error, declaring) ? error : undefined;
declare const screen: Postprocessor;
declare const hostStore: PassageStore;
export const caughtByPart = (error: unknown): boolean =>
  isUnavailableError(error, screen) || isUnavailableError(error, hostStore);

// The passage type, the second parameter of the port (ADR 0015).
type Label = { readonly setid: string; readonly year: number };
type Year<Y> = { readonly year: Y };
type Of<P extends Passage> = Promise<RetrievalResult<P>>;
declare const engine: Retriever<string, StoredPassage<Label>>;
declare const live: Retriever<string, Passage<Label>>;
declare const pubmed: Retriever<
  string,
  StoredPassage<{ readonly pmid: string }>
>;
declare const store: PassageStore;

// A live source gives a passage with the id of its document as source and
// without seq, start and end, and a passage in an order only has no score.
export const web: Retriever<string, Passage<{ readonly url: string }>> = {
  unavailable: [],
  retrieve: async () => ({
    passages: [
      {
        passage: {
          id: 'u1',
          text: 'a result',
          source: 'u',
          metadata: { url: 'u' },
        },
      },
    ],
    failures: new Map(),
  }),
};

// An engine is a retriever of plain passages: its filter takes more fields,
// and it gives more. A live source is not a retriever of stored passages.
export const widenedPassage: Retriever<string, Passage<Label>> = engine;
export const narrowed: Retriever<string, StoredPassage<Label>> = live; // TS2322
// A filter on year: number could reach a retriever whose year is 2026, and
// so could the filter of a composite.
declare const narrowYear: Retriever<string, Passage<Year<2026>>>;
export const wideYear: Retriever<string, Passage<Year<number>>> = narrowYear; // TS2322
type YearFusion<Y> = FusionRetriever<string, Passage<Year<Y>>>;
declare const narrowFusion: YearFusion<2026>;
export const wideFusion: YearFusion<number> = narrowFusion; // TS2322

// The metadata is typed.
export const typo = async (): Promise<unknown> =>
  (await engine.retrieve('q')).passages[0]?.passage.metadata.setId; // TS2551

// The filter is typed by the passage: its fields and its values. The default
// metadata keeps any metadata.<column> with any value.
type LabelFilter = Filter<StoredPassage<Label>>;
export const filters: LabelFilter[] = [
  { field: 'metadata.year', operator: '>=', value: 2020 },
  { field: 'source', operator: 'in', value: ['a', 'b'] },
  { field: 'metadata.setId', operator: '==', value: 'x' }, // TS2820
  { field: 'metadata.year', operator: '>', value: 'last year' }, // TS2322
];
// A composition generic over its passages filters on the null of a metadata
// field of its constraint, and one generic over the metadata also on the
// values of a stored field (ADR 0033).
export const citedFilter = <
  P extends Passage<{ readonly doi?: string }>,
>(): Filter<P> => ({ field: 'metadata.doi', operator: '!=', value: null });
export const citedSourceFilter = <M extends { readonly doi?: string }>(
  source: string,
): Filter<StoredPassage<M>> => ({
  operator: 'OR',
  conditions: [
    { field: 'source', operator: '==', value: source },
    { field: 'seq', operator: 'in', value: [0, 1] },
  ],
});
// prettier-ignore
export const citedFilterTypo = <P extends Passage<{ readonly doi?: string }>>(): Filter<P> => ({ field: 'metadata.dio', operator: '==', value: null }); // TS2322
// prettier-ignore
export const citedSeqOfWords = <M extends { readonly doi?: string }>(): Filter<StoredPassage<M>> => ({ field: 'seq', operator: '==', value: 'one' }); // TS2322
// prettier-ignore
export const listOfWords: LabelFilter = { field: 'seq', operator: 'in', value: ['one'] }; // TS2322
export const liveFilter: Filter<Passage<Label>> = {
  field: 'seq', // TS2322
  operator: '==',
  value: 0,
};
export const bag: Filter = { field: 'metadata.x', operator: '==', value: 1 };

// ContextWindow needs stored passages: it goes over an engine and over a
// fusion of engines, and not over a live source.
const engines = new FusionRetriever({
  retrievers: { labels: { retriever: engine }, more: { retriever: engine } },
});
export const fusedEngines: Of<StoredPassage<Label>> = engines.retrieve('q');
export const overEngines = new PostprocessingRetriever({
  retriever: engines,
  postprocessors: [new LongContextReorder(), new ContextWindow({ store })],
});
export const overLive = new PostprocessingRetriever({
  retriever: web,
  postprocessors: [new ContextWindow({ store })], // TS2322
});
export const reorderLive = new PostprocessingRetriever({
  retriever: web,
  postprocessors: [new LongContextReorder()],
});

// A fusion of a live source and an engine gives their common type,
// Passage<Label>, so it takes no ContextWindow.
const mixed = new FusionRetriever({
  retrievers: { live: { retriever: live }, engine: { retriever: engine } },
});
export const common: Of<Passage<Label>> = mixed.retrieve('q');
export const stored: Of<StoredPassage<Label>> = mixed.retrieve('q'); // TS2322
export const mixedWindow = new PostprocessingRetriever({
  retriever: mixed,
  postprocessors: [new ContextWindow({ store })], // TS2322
});
// Two metadata types fuse only with a type argument that names their union.
export const two = new FusionRetriever({
  retrievers: { engine: { retriever: engine }, pubmed: { retriever: pubmed } }, // TS2322
});
type Both = StoredPassage<Label> | StoredPassage<{ readonly pmid: string }>;
export const both = new FusionRetriever<string, Both>({
  retrievers: { engine: { retriever: engine }, pubmed: { retriever: pubmed } },
});

// The ports are generic in their parameter, not in their method (the island
// rule): P comes from the retriever, and each built-in takes it with no type
// argument, as its method is generic.
declare const model: ConstructorParameters<typeof RerankRetriever>[0]['model'];
export const reranked: Of<StoredPassage<Label>> = new PostprocessingRetriever({
  retriever: new RerankRetriever({ retriever: engine, model }),
  postprocessors: [new ContextWindow({ store })],
}).retrieve('q');
declare const embeddingModel: ConstructorParameters<
  typeof EmbeddingRerankRetriever
>[0]['model'];
export const embeddingReranked: Of<StoredPassage<Label>> =
  new PostprocessingRetriever({
    retriever: new EmbeddingRerankRetriever({
      retriever: engine,
      model: embeddingModel,
    }),
    postprocessors: [new ContextWindow({ store })],
  }).retrieve('q');
export const ranked: Of<StoredPassage<Label>> = new FusionRetriever({
  retrievers: { labels: { retriever: engine }, more: { retriever: engine } },
  fusion: new RankFusion(),
}).retrieve('q');
// A host writes a postprocessor or a fusion for its own passage type, and
// gives back passages of that type with no assertion.
const pinned: StoredPassage<Label> = {
  id: 'p1',
  text: 'a pinned label',
  metadata: { setid: 's', year: 2026 },
  source: 'labels',
  seq: 0,
  start: 0,
  end: 14,
};
const pin: Postprocessor<StoredPassage<Label>> = {
  unavailable: [],
  postprocess: async (passages) => [{ passage: pinned }, ...passages],
};
const firstList: Fusion<RankedDoc> = {
  fuse: (inputs) =>
    (inputs[0]?.docs ?? []).map(({ id }, rank) => ({
      id,
      score: 1 / (rank + 1),
    })),
};
// A pin adds a passage without a score, so it goes over a list of order
// only: a fusion gives scores, and the host types it as a retriever of order
// first (#5400).
const hostFusion: Retriever<string, StoredPassage<Label>> = new FusionRetriever(
  {
    retrievers: { labels: { retriever: engine }, more: { retriever: engine } },
    fusion: firstList,
  },
);
export const hosted: Of<StoredPassage<Label>> = new PostprocessingRetriever({
  retriever: hostFusion,
  postprocessors: [pin, new LongContextReorder()],
}).retrieve('q');

// A score fusion reads scores, so each retriever under it gives scored
// passages: a live source of order only does not compile under a
// ScoreFusion, in a FusionRetriever and a MultiQueryRetriever, nor do its
// docs in the fusion itself (#5400). Engines, and a fusion, which gives
// fused scores, compile under it. Both composites give scored passages.
declare const languageModel: ConstructorParameters<
  typeof MultiQueryRetriever
>[0]['model'];
declare const scoredEngine: Retriever<
  string,
  StoredPassage<Label>,
  ScoredPassage<StoredPassage<Label>>
>;
declare const liveSearch: Retriever<QueryType, Passage<Label>>;
const byScore = () =>
  new ScoreFusion({ normalizer: minMax(), combination: sum() });
export const scoredEngines: Promise<
  RetrievalResult<StoredPassage<Label>, ScoredPassage<StoredPassage<Label>>>
> = new FusionRetriever({
  retrievers: {
    labels: { retriever: scoredEngine },
    more: { retriever: scoredEngine },
  },
  fusion: byScore(),
}).retrieve('q');
export const scoredFusion = new FusionRetriever({
  retrievers: {
    mixed: { retriever: mixed },
    engine: { retriever: scoredEngine },
  },
  fusion: byScore(),
});
export const scoredLive = new FusionRetriever({
  retrievers: {
    live: { retriever: live }, // TS2322
    engine: { retriever: scoredEngine },
  },
  fusion: byScore(),
});
export const multiScored: Promise<
  RetrievalResult<Passage<Label>, ScoredPassage<Passage<Label>>>
> = new MultiQueryRetriever({
  retriever: liveSearch,
  model: languageModel,
}).retrieve('q');
export const multiScoredLive = new MultiQueryRetriever({
  retriever: liveSearch, // TS2322
  model: languageModel,
  fusion: byScore(),
});
// A PostprocessingRetriever gives the kind of its retriever, and each of its
// postprocessors takes that kind (#5400). The built-ins keep the kind they
// get. A host postprocessor of order only, such as the pin, does not go over
// a scored retriever, nor one that reads scores over a list of order only.
// A RerankRetriever gives scores over a list of order only, so it goes under
// a score fusion.
const cutoff: Postprocessor<
  StoredPassage<Label>,
  ScoredPassage<StoredPassage<Label>>
> = {
  unavailable: [],
  postprocess: async (passages) => passages.filter(({ score }) => score >= 0.5),
};
type ScoredLabels = Promise<
  RetrievalResult<StoredPassage<Label>, ScoredPassage<StoredPassage<Label>>>
>;
export const keptScores: ScoredLabels = new PostprocessingRetriever({
  retriever: scoredEngine,
  postprocessors: [
    cutoff,
    new Collapse(),
    new LongContextReorder(),
    new ContextWindow({ store }),
  ],
}).retrieve('q');
const orderOnly = new PostprocessingRetriever({
  retriever: engine,
  postprocessors: [new Collapse(), new LongContextReorder()],
});
export const keptOrder: Of<StoredPassage<Label>> = orderOnly.retrieve('q');
export const notScored: ScoredLabels = orderOnly.retrieve('q'); // TS2322
export const pinnedScores = new PostprocessingRetriever({
  retriever: scoredEngine,
  postprocessors: [pin], // TS2322
});
export const cutOrder = new PostprocessingRetriever({
  retriever: engine,
  postprocessors: [cutoff], // TS2322
});
export const rerankedLive = new FusionRetriever({
  retrievers: {
    live: { retriever: new RerankRetriever({ retriever: live, model }) },
    engine: { retriever: scoredEngine },
  },
  fusion: byScore(),
});
export const embeddingRerankedLive = new FusionRetriever({
  retrievers: {
    live: {
      retriever: new EmbeddingRerankRetriever({
        retriever: live,
        model: embeddingModel,
      }),
    },
    engine: { retriever: scoredEngine },
  },
  fusion: byScore(),
});
export const unscoredDocs = byScore().fuse([
  { name: 'web', weight: 1, docs: [{ id: 'u1' }] }, // TS2322
]);

// An engine is typed by the metadata that its store reads from each row: the
// store's required `metadata` gives M, and every retriever over the store
// gives StoredPassage<M> (ADR 0015).
const label = (columns: Metadata): Label => {
  const { setid, year } = columns;
  if (typeof setid !== 'string' || typeof year !== 'number') {
    throw new TypeError('A label has a setid and a year');
  }
  return { setid, year };
};
type Article = { readonly pmid: string };
const article = (columns: Metadata): Article => {
  const { pmid } = columns;
  if (typeof pmid !== 'string') throw new TypeError('An article has a pmid');
  return { pmid };
};
type SqliteOptions = ConstructorParameters<typeof SqlitePassageStore>[0];
declare const database: SqliteOptions['database'];
declare const queryable: Pick<PostgresQueryable, 'query'>;
declare const embeddings: ConstructorParameters<
  typeof SqliteEmbeddingRetriever
>[0]['model'];
const labels = new SqlitePassageStore({
  database,
  passages: 'labels',
  metadata: label,
});
const keyword = new SqliteBM25Retriever({
  matching: new CommonTermsMatch(
    new SqliteKeywordIndex({ store: labels, table: 'labels_fts' }),
    { cutoffFrequency: 20_000 },
  ),
});
const embedding = new SqliteEmbeddingRetriever({
  search: new SqliteExactSearch(
    new SqlitePassageVectors({ store: labels, table: 'label_vectors' }),
  ),
  model: embeddings,
});
const articles = new PostgresPassageStore({
  queryable,
  passages: 'articles',
  metadata: article,
});
const articleKeyword = new PgvectorKeywordRetriever({
  matching: new DropMostFrequent(
    new PostgresKeywordIndex({ store: articles, column: 'search' }),
  ),
});
export const typedStore: Promise<ReadonlyMap<string, StoredPassage<Label>>> =
  labels.get(['p1']);
export const typedKeyword: Of<StoredPassage<Label>> = keyword.retrieve('q');
// A live source beside an engine class of one metadata type fuses to their
// common passage type, in either order, as an array of both did.
export const liveFirst: Of<Passage<Label>> = new FusionRetriever({
  retrievers: { live: { retriever: live }, keyword: { retriever: keyword } },
}).retrieve('q');
export const engineFirst: Of<Passage<Label>> = new FusionRetriever({
  retrievers: { keyword: { retriever: keyword }, live: { retriever: live } },
}).retrieve('q');
export const typedMany: Promise<RetrievalResult<StoredPassage<Label>>[]> =
  embedding.retrieveMany(['q']);
export const typedArticles: Of<StoredPassage<Article>> =
  new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({ store: articles, table: 'article_vectors' }),
    ),
    model: embeddings,
  }).retrieve('q');
// The store's metadata is required: the bag is `(columns) => columns`.
export const untyped = new SqlitePassageStore({ database, passages: 'x' }); // TS2741
export const bagged: Of<StoredPassage> = new SqliteBM25Retriever({
  matching: new CommonTermsMatch(
    new SqliteKeywordIndex({
      store: new SqlitePassageStore({
        database,
        passages: 'x',
        metadata: (columns) => columns,
      }),
      table: 'x_fts',
    }),
    { cutoffFrequency: 20_000 },
  ),
}).retrieve('q', {
  filter: { field: 'metadata.any', operator: '==', value: 1 },
});

// The filter of an engine is checked against its M: a field that M lacks and
// a value of the wrong type do not compile.
export const lacking = keyword.retrieve('q', {
  filter: { field: 'metadata.setId', operator: '==', value: 's' }, // TS2820
});
export const wrongValue = embedding.retrieve('q', {
  filter: { field: 'metadata.year', operator: '>=', value: '2020' }, // TS2322
});
export const articleFilter = articleKeyword.retrieve('q', {
  filter: { field: 'metadata.pmid', operator: 'in', value: ['1', '2'] },
});
// An engine of a narrower metadata value is not one of a wider value.
declare const year2026: SqliteBM25Retriever<Year<2026>>;
export const anyYear: SqliteBM25Retriever<Year<number>> = year2026; // TS2322

// A fusion of two engines of one M keeps StoredPassage<M>, so ContextWindow
// follows it. Two engines of different M fuse only when the type argument
// names their union, as the paper wants: no inferred type covers both, and
// the union is not the intersection.
const sameM = new FusionRetriever({
  retrievers: {
    keyword: { retriever: keyword },
    embedding: { retriever: embedding },
  },
});
export const sameMetadata: Of<StoredPassage<Label>> = sameM.retrieve('q');
export const sameWindow = new PostprocessingRetriever({
  retriever: sameM,
  postprocessors: [new ContextWindow({ store: labels })],
});
export const twoM = new FusionRetriever({
  retrievers: {
    keyword: { retriever: keyword },
    articleKeyword: { retriever: articleKeyword }, // TS2322
  },
});
type Either = StoredPassage<Label> | StoredPassage<Article>;
const eitherM = new FusionRetriever<string, Either>({
  retrievers: {
    keyword: { retriever: keyword },
    articleKeyword: { retriever: articleKeyword },
  },
});
export const either: Of<Either> = eitherM.retrieve('q');
type LabelAndArticle = StoredPassage<Label & Article>;
export const intersection: Of<LabelAndArticle> = eitherM.retrieve('q'); // TS2322
// ContextWindow takes the M of its store: the store of articles widens no
// label, and the store of labels widens no article of a fusion of both.
export const otherStore = new PostprocessingRetriever({
  retriever: keyword,
  postprocessors: [new ContextWindow({ store: articles })], // TS2322
});
export const oneStoreOfTwo = new PostprocessingRetriever({
  retriever: eitherM,
  postprocessors: [new ContextWindow({ store: labels })], // TS2322
});

// A Collapse names a field of its passage type: any metadata key of the
// default StoredPassage, the keys of M with a type argument; with no field it
// collapses by source, which every passage type has (ADR 0031).
export const bySource = new Collapse();
export const byLabel = new Collapse<StoredPassage<Label>>({
  field: 'metadata.setid',
});
export const byTypo = new Collapse<StoredPassage<Label>>({
  field: 'metadata.setId', // TS2820
});
export const liveDefault = new Collapse<Passage<Label>>();
export const liveSource = new Collapse<Passage<Label>>({ field: 'source' });
export const liveField = new Collapse<Passage<Label>>({
  field: 'metadata.year',
});
// The passages without a value collapse to one group or expand to one each;
// Solr's third policy, ignore, is not offered (ADR 0025).
export const expandNulls = new Collapse<Passage<Label>>({
  field: 'metadata.year',
  nullPolicy: 'expand',
});
export const ignoreNulls = new Collapse({
  nullPolicy: 'ignore', // TS2322
});
export const collapsed: Of<StoredPassage<Label>> = new PostprocessingRetriever({
  retriever: keyword,
  postprocessors: [
    new Collapse<StoredPassage<Label>>({ field: 'metadata.year', size: 2 }),
  ],
}).retrieve('q');
// With no type argument, the passages of the retriever check the field: a
// key that M lacks does not compile over the Label engine, while a key of M
// and a stored field do; a bag engine takes any key. A Collapse with no type
// argument is one of StoredPassage, so over a live retriever its Collapse
// names its passage type.
export const untypedField: Of<StoredPassage<Label>> =
  new PostprocessingRetriever({
    retriever: keyword,
    postprocessors: [
      new Collapse({ field: 'metadata.year' }),
      new Collapse({ field: 'seq' }),
      new Collapse({ field: 'source' }),
      new Collapse(),
    ],
  }).retrieve('q');
export const untypedLacking = new PostprocessingRetriever({
  retriever: keyword,
  postprocessors: [new Collapse({ field: 'metadata.setId' })], // TS2322
});
export const bagField: Of<StoredPassage> = new PostprocessingRetriever({
  retriever: new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'x',
          metadata: (columns) => columns,
        }),
        table: 'x_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  }),
  postprocessors: [new Collapse({ field: 'metadata.anything' })],
}).retrieve('q');
export const liveNoSource = new PostprocessingRetriever({
  retriever: live,
  postprocessors: [new Collapse()], // TS2322
});
export const liveYear: Of<Passage<Label>> = new PostprocessingRetriever({
  retriever: live,
  postprocessors: [new Collapse<Passage<Label>>({ field: 'metadata.year' })],
}).retrieve('q');
declare const scoredLabels: Parameters<
  Postprocessor<StoredPassage<Label>>['postprocess']
>[0];
export const direct = new Collapse({ field: 'metadata.setid' }).postprocess(
  scoredLabels,
);
export const directLacking = new Collapse({
  field: 'metadata.nope',
}).postprocess(scoredLabels); // TS2345
// A Collapse is a Postprocessor of a typed and of a bag passage type.
export const typedPort: Postprocessor<StoredPassage<Label>> = new Collapse({
  field: 'metadata.year',
});
export const typedPortOfP: Postprocessor<StoredPassage<Label>> = new Collapse<
  StoredPassage<Label>
>({ field: 'metadata.setid' });
export const bagPort: Postprocessor<StoredPassage> = new Collapse({
  field: 'metadata.anything',
});
export const livePort: Postprocessor<Passage<Label>> = new Collapse<
  Passage<Label>
>({ field: 'metadata.year' });
// A composition generic over its passage type holds a Collapse of a field of
// its constraint, and names its retrievers by FusionRetrieverOptions (ADR 0033).
type Cited = Passage<{ readonly doi?: string }>;
export class CitedFusion<
  Q extends QueryType,
  P extends Cited,
  F,
  K extends string,
  I extends RankedPassage<P>,
> implements Retriever<Q, P, Rescored<I>> {
  readonly unavailable: readonly UnavailableErrorClass[];
  readonly #search: Retriever<Q, P, Rescored<I>>;
  constructor(retrievers: FusionRetrieverOptions<Q, P, F, K, I>['retrievers']) {
    this.#search = new PostprocessingRetriever({
      retriever: new FusionRetriever<Q, P, F, K, I>({ retrievers }),
      postprocessors: [
        new Collapse<P, 'metadata.doi'>({
          field: 'metadata.doi',
          nullPolicy: 'expand',
        }),
      ],
      rankWindowSize: 50,
    });
    this.unavailable = this.#search.unavailable;
  }
  retrieve(query: Q): Promise<RetrievalResult<P, Rescored<I>>> {
    return this.#search.retrieve(query);
  }
}
declare const cited: Retriever<string, Cited>;
export const citedFusion: Retriever<string, Cited> = new CitedFusion({
  first: { retriever: cited },
  second: { retriever: cited, weight: 0.5 },
});

// Every async port takes `signal`, the name of the DOM, fetch, Node and
// every other zukhruf package; the old `abortSignal` is gone, with no alias
// (ADR 0017).
declare const signal: AbortSignal;
export const retrieved = plain.retrieve('q', { signal });
export const oldRetrieve = plain.retrieve('q', { abortSignal: signal }); // TS2353
declare const postprocessor: Postprocessor;
export const signalled = postprocessor.postprocess([], 'q', { signal });
export const oldPostprocess = postprocessor.postprocess([], 'q', {
  abortSignal: signal, // TS2353
});
export const got = store.get(['a'], { signal });
export const oldGet = store.get(['a'], { abortSignal: signal }); // TS2353
export const window = store.neighbours({
  source: 's',
  seq: 0,
  windowSize: 1,
  signal,
});
export const oldWindow = store.neighbours({
  source: 's',
  seq: 0,
  windowSize: 1,
  abortSignal: signal, // TS2353
});
// A host queryable reads the signal of each query.
export const cancelling: Pick<PostgresQueryable, 'query'> = {
  query: async (_sql, _parameters, options) => {
    options?.signal?.throwIfAborted();
    return [];
  },
};
export type OldQueryable = NonNullable<
  Parameters<PostgresQueryable['query']>[2]
>['abortSignal']; // TS2339

// Each keyword retriever takes a match of its own engine, a Strategy over
// the keyword index of that engine (ADR 0027): the match is required, the old
// `index` and `operator` options are gone with no alias, an option means
// something only on the match that reads it, and a match takes only the
// keyword index of its own engine.
declare const sqlServerQueryable: Pick<SqlServerQueryable, 'query'>;
const documents = new SqlServerPassageStore({
  queryable: sqlServerQueryable,
  passages: 'documents',
  metadata: (columns) => columns,
});
const labelsIndex = new SqliteKeywordIndex({
  store: labels,
  table: 'labels_fts',
});
const articlesIndex = new PostgresKeywordIndex({
  store: articles,
  column: 'search',
});
const documentsIndex = new SqlServerKeywordIndex({
  store: documents,
  table: 'documents',
});
export const sqliteMatches: SqliteMatch<Label>[] = [
  new AndMatch(labelsIndex),
  new OrMatch(labelsIndex),
  new CommonTermsMatch(labelsIndex, { cutoffFrequency: 20_000 }),
];
export const postgresMatches: PostgresMatch<Article>[] = [
  new AllWords(articlesIndex),
  new DropMostFrequent(articlesIndex),
  new DropMostFrequent(articlesIndex, { dropTokensThreshold: 10 }),
];
export const sqlServerMatches: SqlServerMatch<Metadata>[] = [
  new FreeText(documentsIndex),
  new ContainsAll(documentsIndex),
  new ContainsAny(documentsIndex),
];
export const sqliteMatching: Of<StoredPassage<Label>> = new SqliteBM25Retriever(
  { matching: new OrMatch(labelsIndex) },
).retrieve('q');
export const postgresMatching: Of<StoredPassage<Article>> =
  new PgvectorKeywordRetriever({
    matching: new AllWords(articlesIndex),
  }).retrieve('q');
export const sqlServerMatching: Of<StoredPassage> =
  new SqlServerKeywordRetriever({
    matching: new ContainsAny(documentsIndex),
  }).retrieve('q');
export const sqliteNoMatch = new SqliteBM25Retriever({}); // TS2741
// BM25's k1 and b are options of the retriever, the searcher's similarity,
// not of a match, and each is a number.
export const sqliteTuned = new SqliteBM25Retriever({
  matching: new OrMatch(labelsIndex),
  k1: 0.9,
  b: 0.4,
});
export const sqliteTextK1 = new SqliteBM25Retriever({
  matching: new OrMatch(labelsIndex),
  k1: '0.9', // TS2322
});
export const orWithK1 = new OrMatch(labelsIndex, { k1: 0.9 }); // TS2554
// A match gives an FTS5 query and how many of its phrases score, never SQL.
export const hostHits: SqliteHits = { match: '"a" OR "b"', scored: 2 };
export const noHits: SqliteHits = 'none';
export const unscoredHits: SqliteHits = { match: '"a"' }; // TS2322
export const sqlHits: SqliteHits = { sql: 'SELECT 1', parameters: [] }; // TS2353
export const hostSqliteMatch: SqliteMatch<Label> = {
  index: labelsIndex,
  hits: (query) => ({
    match: `"${query.kind === 'keywords' ? query.keywords.join('" OR "') : query.text}"`,
    scored: 1,
  }),
};
// A match may weight the columns of the FTS5 table, each weight a number.
export const hostWeightedMatch: SqliteMatch<Label> = {
  index: labelsIndex,
  hits: () => ({ match: '"a" OR "b"', scored: 2, weights: [10, 1] }),
};
export const textWeights: SqliteHits = {
  match: '"a"',
  scored: 1,
  weights: ['2'], // TS2322
};
export const sqliteIndex = new SqliteBM25Retriever({
  matching: new OrMatch(labelsIndex),
  index: 'labels_fts', // TS2353
});
export const postgresOperator = new PgvectorKeywordRetriever({
  matching: new AllWords(articlesIndex),
  operator: 'AND', // TS2353
});
export const sqlServerPredicate = new SqlServerKeywordRetriever({
  matching: new ContainsAll(documentsIndex),
  predicate: 'CONTAINS', // TS2353
});
export const commonTermsNoCutoff = new CommonTermsMatch(labelsIndex); // TS2554
const cutoffFrequency = { cutoffFrequency: 20_000 };
export const andWithCutoff = new AndMatch(labelsIndex, cutoffFrequency); // TS2554
export const frequencyWithCutoff = new DropMostFrequent(articlesIndex, {
  cutoffFrequency: 20_000, // TS2353
});
const and = { operator: 'AND' } as const;
export const containsWithOperator = new ContainsAll(documentsIndex, and); // TS2554
// A type argument has the check of a constructor argument.
type Given<Parameter, Argument extends Parameter> = Argument;
export type SqliteGivenPostgres = Given<
  ConstructorParameters<typeof AndMatch<Metadata>>[0],
  typeof articlesIndex // TS2344
>;
export type PostgresGivenSqlServer = Given<
  ConstructorParameters<typeof AllWords<Metadata>>[0],
  typeof documentsIndex // TS2344
>;
export type SqlServerGivenSqlite = Given<
  ConstructorParameters<typeof FreeText<Metadata>>[0],
  typeof labelsIndex // TS2344
>;
export const sqliteGivenPostgresMatch = new SqliteBM25Retriever({
  matching: new AllWords(articlesIndex), // TS2322
});
// Each engine's match names its own keyword index class, so the retrievers
// refuse each other's matches by the index, though every match gives
// hits(...).
export const postgresGivenSqlServerMatch = new PgvectorKeywordRetriever({
  matching: new FreeText(documentsIndex), // TS2322
});
export const sqlServerGivenPostgresMatch = new SqlServerKeywordRetriever({
  matching: new AllWords(articlesIndex), // TS2322
});
// Each engine's vector search names its own passage vectors class, so the
// embedding retrievers refuse each other's searches.
const documentVectors = new SqlServerPassageVectors({
  store: documents,
  table: 'document_vectors',
});
const articleVectors = new PostgresPassageVectors({
  store: articles,
  table: 'article_vectors',
});
export const postgresGivenSqlServerSearch = new PgvectorEmbeddingRetriever({
  search: new ExactSearch(documentVectors), // TS2375
  model: embeddings,
});
export const sqlServerGivenPostgresSearch = new SqlServerEmbeddingRetriever({
  search: new HnswSearch(articleVectors), // TS2375
  model: embeddings,
});
const labelVectors = new SqlitePassageVectors({
  store: labels,
  table: 'label_vectors',
});
export const sqliteGivenPostgresSearch = new SqliteEmbeddingRetriever({
  search: new PgvectorExactSearch(articleVectors), // TS2375
  model: embeddings,
});
export const postgresGivenSqliteSearch = new PgvectorEmbeddingRetriever({
  search: new MemoryExactSearch(labelVectors), // TS2375
  model: embeddings,
});

// A score threshold is an option of the object that knows the scale of its
// scores: each embedding retriever, with the cosine similarity, and
// RerankRetriever, with the score of its model. A call does not take one, so a fusion never
// gives it to a keyword retriever (ADR 0019).
export const thresholds = [
  new SqliteEmbeddingRetriever({
    search: new SqliteExactSearch(
      new SqlitePassageVectors({ store: labels, table: 'label_vectors' }),
    ),
    model: embeddings,
    scoreThreshold: 0.5,
  }),
  new SqliteEmbeddingRetriever({
    search: new MemoryExactSearch(
      new SqlitePassageVectors({ store: labels, table: 'label_vectors' }),
    ),
    model: embeddings,
    scoreThreshold: 0.5,
  }),
  new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({ store: articles, table: 'article_vectors' }),
    ),
    model: embeddings,
    scoreThreshold: 0.5,
  }),
  new PgvectorEmbeddingRetriever({
    search: new HnswSearch(
      new PostgresPassageVectors({ store: articles, table: 'article_vectors' }),
    ),
    model: embeddings,
    scoreThreshold: 0.5,
  }),
  new SqlServerEmbeddingRetriever({
    search: new ExactSearch(
      new SqlServerPassageVectors({
        store: documents,
        table: 'document_vectors',
      }),
    ),
    model: embeddings,
    scoreThreshold: 0.5,
  }),
  new SqlServerEmbeddingRetriever({
    search: new ApproximateSearch(
      new SqlServerPassageVectors({
        store: documents,
        table: 'document_vectors',
      }),
    ),
    model: embeddings,
    scoreThreshold: 0.5,
  }),
  new RerankRetriever({ retriever: plain, model, scoreThreshold: 0.5 }),
  new EmbeddingRerankRetriever({
    retriever: plain,
    model: embeddingModel,
    scoreThreshold: 0.5,
  }),
];
export const perCall = embedding.retrieve('q', {
  scoreThreshold: 0.5, // TS2353
});

// A composite that reranks or fuses keeps every field of a host's item and
// replaces only its score (ADR 0024). Rescored<RankedPassage<P>> is
// ScoredPassage<P> both ways, so a caller of a plain retriever does not
// change.
declare const rescoredLabel: Rescored<RankedPassage<StoredPassage<Label>>>;
declare const scoredLabel: ScoredPassage<StoredPassage<Label>>;
export const rescoredIsScored: ScoredPassage<StoredPassage<Label>> =
  rescoredLabel;
export const scoredIsRescored: Rescored<RankedPassage<StoredPassage<Label>>> =
  scoredLabel;
// A host's collapsed hit, as Elasticsearch's inner_hits sits on the hit.
type Collapsed = RankedPassage<StoredPassage<Label>> & {
  readonly innerHits: { readonly total: number };
};
declare const collapsing: Retriever<string, StoredPassage<Label>, Collapsed>;
const totalOf = async (
  retriever: Retriever<string, StoredPassage<Label>, Rescored<Collapsed>>,
): Promise<[total: number | undefined, score: number | undefined]> => {
  const [hit] = (await retriever.retrieve('q')).passages;
  return [hit.innerHits.total, hit.score];
};
const rerankedHits = new RerankRetriever({ retriever: collapsing, model });
export const keptByRerank = totalOf(rerankedHits);
export const keptByEmbeddingRerank = totalOf(
  new EmbeddingRerankRetriever({
    retriever: collapsing,
    model: embeddingModel,
  }),
);
export const keptByFusion = totalOf(
  new FusionRetriever({
    retrievers: {
      labels: { retriever: collapsing },
      more: { retriever: collapsing },
    },
  }),
);
export const keptByScoreFusion = totalOf(
  new FusionRetriever({
    retrievers: {
      labels: { retriever: rerankedHits },
      more: { retriever: rerankedHits },
    },
    fusion: byScore(),
  }),
);
export const keptByPostprocessing = totalOf(
  new PostprocessingRetriever({
    retriever: rerankedHits,
    postprocessors: [new Collapse(), new LongContextReorder()],
  }),
);
// The item of a fusion is the common item of its retrievers, as its passage
// type is their common passage type: beside a plain engine, the hit's field
// is not in the type. Items that differ in fields of their own fuse only once
// the caller names their union, as two metadata types do, and a reader
// narrows by the field. One retriever annotated as the union names it and
// keeps the literal names, so a name with ':' still does not compile; type
// arguments would make K string and turn the name checks off.
export const plainAndHit = async () =>
  (
    await new FusionRetriever({
      retrievers: {
        engine: { retriever: engine },
        collapsing: { retriever: collapsing },
      },
    }).retrieve('q')
  ).passages[0];
export type InnerHitsOfPlainAndHit = NonNullable<
  Awaited<ReturnType<typeof plainAndHit>>
>['innerHits']; // TS2339
export const scoredAndHit = new FusionRetriever({
  retrievers: {
    engine: { retriever: scoredEngine },
    collapsing: { retriever: collapsing }, // TS2322
  },
});
type ScoredOrCollapsed = ScoredPassage<StoredPassage<Label>> | Collapsed;
const widenedCollapsing: Retriever<
  string,
  StoredPassage<Label>,
  ScoredOrCollapsed
> = collapsing;
export const namedUnion = async (): Promise<number | undefined> => {
  const [item] = (
    await new FusionRetriever({
      retrievers: {
        engine: { retriever: scoredEngine },
        collapsing: { retriever: widenedCollapsing },
      },
    }).retrieve('q')
  ).passages;
  return 'innerHits' in item ? item.innerHits.total : item.score;
};
export const namedUnionPathName = new FusionRetriever({
  retrievers: {
    engine: { retriever: scoredEngine },
    'labels:collapsing': { retriever: widenedCollapsing }, // TS2322
  },
});
// A host rerank does not widen to a plain one either: the item parameter
// keeps the comparison by type arguments, where the method `retrieve` would
// take a string by structure.
const issueRerank = new RerankRetriever({ retriever: issues, model });
const issueEmbeddingRerank = new EmbeddingRerankRetriever({
  retriever: issues,
  model: embeddingModel,
});
export const widenedRerank: RerankRetriever = issueRerank; // TS2322
// prettier-ignore
export const widenedEmbeddingRerank: EmbeddingRerankRetriever = issueEmbeddingRerank; // TS2322

// SQL Server refused the approximate search; the cause is its error.
export const approximateRefused = (error: unknown): unknown =>
  error instanceof ApproximateSearchUnavailableError ? error.cause : undefined;

// Field collapsing in the engine (ADR 0028): a sum only over keyword scores,
// only the fields the passages have, a collapse only on a grouped item, the
// values typed by the field, and SQL only from fragments.
type Tagged = {
  readonly tags: readonly string[];
  readonly lang: string | null;
};
declare const tagged: SqlitePassageStore<Tagged>;
const taggedIndex = new SqliteKeywordIndex({
  store: tagged,
  table: 'tagged_fts',
});
const taggedSqliteVectors = new SqlitePassageVectors({
  store: tagged,
  table: 'v',
});
const oneOfSource = new FieldCollapse({ field: 'source' });
const summed = new FieldCollapse({
  field: 'source',
  groupScore: new SumScore(),
});
export const summedWords = new SqliteBM25Retriever({
  matching: new OrMatch(taggedIndex),
  grouping: summed,
});
export const bestMeaning = new SqliteEmbeddingRetriever({
  search: new SqliteExactSearch(taggedSqliteVectors),
  model: embeddings,
  grouping: oneOfSource,
});
// prettier-ignore
export const summedMeaning = new SqliteEmbeddingRetriever({ search: new SqliteExactSearch(taggedSqliteVectors), model: embeddings, grouping: summed }); // TS2322
// prettier-ignore
export const summedMemoryMeaning = new SqliteEmbeddingRetriever({ search: new MemoryExactSearch(taggedSqliteVectors), model: embeddings, grouping: summed }); // TS2322
// prettier-ignore
export const chainedSumMeaning = new SqliteEmbeddingRetriever({ search: new SqliteExactSearch(taggedSqliteVectors), model: embeddings, grouping: new FieldCollapse({ field: 'metadata.lang', over: summed }) }); // TS2322
// prettier-ignore
export const noSuchField = new SqliteBM25Retriever({ matching: new OrMatch(taggedIndex), grouping: new FieldCollapse({ field: 'metadata.author' }) }); // TS2322
// prettier-ignore
export const noSuchFieldBelow = new SqliteBM25Retriever({ matching: new OrMatch(taggedIndex), grouping: new FieldCollapse({ field: 'metadata.lang', over: new FieldCollapse({ field: 'metadata.author' }) }) }); // TS2322
// prettier-ignore
export const sumOverHeads = new FieldCollapse({ field: 'metadata.lang', over: oneOfSource, groupScore: new SumScore() }); // TS2345
// prettier-ignore
export const dropNulls = new FieldCollapse({ field: 'source', nullPolicy: 'drop' }); // TS2322
const byTagsOverSource = new SqliteBM25Retriever({
  matching: new OrMatch(taggedIndex),
  grouping: new FieldCollapse({ field: 'metadata.tags', over: oneOfSource }),
});
export const heads = async () => {
  const head = (await byTagsOverSource.retrieve('q')).passages[0];
  const tags: readonly (string | null)[] | undefined = head.collapse.values;
  const sources: readonly string[] | undefined = head.collapse.over.values;
  const lang: readonly (string | null)[] | undefined = (
    await new SqliteBM25Retriever({
      matching: new OrMatch(taggedIndex),
      grouping: new FieldCollapse({ field: 'metadata.lang' }),
    }).retrieve('q')
  ).passages[0]?.collapse.values;
  const plainItem = (
    await new SqliteBM25Retriever({
      matching: new OrMatch(taggedIndex),
    }).retrieve('q')
  ).passages[0];
  const plain: unknown = plainItem.collapse; // TS2339
  const over: unknown = (await summedWords.retrieve('q')).passages[0]?.collapse
    .over; // TS2339
  const numbers: readonly number[] | undefined = head.collapse.values; // TS2322
  return { tags, sources, lang, numbers, plain, over };
};
// Postgres: a keyword retriever takes a sum; an exact search groups
// similarities, so no sum; HnswSearch walks an index for unheaded groups, so
// it takes one FieldCollapse of MaxScore and no chain, InnerHits, host
// grouping or host group score; a sum is refused by the scale (ADR 0028).
const taggedArticles = new PostgresPassageStore({
  queryable,
  passages: 'tagged_articles',
  metadata: (columns): Tagged => ({
    tags: [],
    lang: typeof columns['lang'] === 'string' ? columns['lang'] : null,
  }),
});
const taggedVectors = new PostgresPassageVectors({
  store: taggedArticles,
  table: 'tagged_article_vectors',
});
export const summedPostgresWords = new PgvectorKeywordRetriever({
  matching: new AllWords(
    new PostgresKeywordIndex({ store: taggedArticles, column: 'search' }),
  ),
  grouping: summed,
});
export const bestPostgresMeaning = new PgvectorEmbeddingRetriever({
  search: new PgvectorExactSearch(taggedVectors),
  model: embeddings,
  grouping: oneOfSource,
});
// prettier-ignore
export const summedPostgresMeaning = new PgvectorEmbeddingRetriever({ search: new PgvectorExactSearch(taggedVectors), model: embeddings, grouping: summed }); // TS2322
export const groupedHnsw = new PgvectorEmbeddingRetriever({
  search: new HnswSearch(taggedVectors),
  model: embeddings,
  grouping: oneOfSource,
});
export const nearestTags = new PgvectorEmbeddingRetriever({
  search: new HnswSearch(taggedVectors),
  model: embeddings,
  grouping: new FieldCollapse({
    field: 'metadata.tags',
    nullPolicy: 'expand',
    groupScore: new MaxScore(),
  }),
});
// prettier-ignore
export const chainedHnsw = new PgvectorEmbeddingRetriever({ search: new HnswSearch(taggedVectors), model: embeddings, grouping: new FieldCollapse({ field: 'metadata.lang', over: oneOfSource }) }); // TS2375
// prettier-ignore
export const hostScoredHnsw = new PgvectorEmbeddingRetriever({ search: new HnswSearch(taggedVectors), model: embeddings, grouping: new FieldCollapse({ field: 'source', groupScore: { aggregate: (score: Fragment, sql: GroupingSqlOf<never>) => sql.sql`min(${score})` } }) }); // TS2375
export const plainHnsw = new PgvectorEmbeddingRetriever({
  search: new HnswSearch(taggedVectors),
  model: embeddings,
});
export const postgresHeads = async () => {
  const tags: readonly (string | null)[] | undefined = (
    await new PgvectorEmbeddingRetriever({
      search: new PgvectorExactSearch(taggedVectors),
      model: embeddings,
      grouping: new FieldCollapse({ field: 'metadata.tags' }),
    }).retrieve('q')
  ).passages[0]?.collapse.values;
  const sources: readonly string[] | undefined = (
    await summedPostgresWords.retrieve('q')
  ).passages[0]?.collapse.values;
  const plain: unknown = (await plainHnsw.retrieve('q')).passages[0]?.collapse; // TS2339
  return { tags, sources, plain };
};
// SQL Server: a keyword retriever takes a sum; an exact search groups
// similarities, so no sum; ApproximateSearch walks a DiskANN index for
// unheaded groups, so it takes one FieldCollapse of MaxScore and no chain,
// InnerHits or host grouping; a sum is refused by the scale (ADR 0028).
const taggedDocuments = new SqlServerPassageStore({
  queryable: sqlServerQueryable,
  passages: 'tagged_documents',
  metadata: (columns): Tagged => ({
    tags: [],
    lang: typeof columns['lang'] === 'string' ? columns['lang'] : null,
  }),
});
const taggedDocumentVectors = new SqlServerPassageVectors({
  store: taggedDocuments,
  table: 'tagged_document_vectors',
});
export const summedSqlServerWords = new SqlServerKeywordRetriever({
  matching: new FreeText(
    new SqlServerKeywordIndex({
      store: taggedDocuments,
      table: 'tagged_documents',
    }),
  ),
  grouping: summed,
});
export const bestSqlServerMeaning = new SqlServerEmbeddingRetriever({
  search: new ExactSearch(taggedDocumentVectors),
  model: embeddings,
  grouping: oneOfSource,
});
// prettier-ignore
export const summedSqlServerMeaning = new SqlServerEmbeddingRetriever({ search: new ExactSearch(taggedDocumentVectors), model: embeddings, grouping: summed }); // TS2322
export const groupedApproximate = new SqlServerEmbeddingRetriever({
  search: new ApproximateSearch(taggedDocumentVectors),
  model: embeddings,
  grouping: oneOfSource,
});
// prettier-ignore
export const chainedApproximate = new SqlServerEmbeddingRetriever({ search: new ApproximateSearch(taggedDocumentVectors), model: embeddings, grouping: new FieldCollapse({ field: 'metadata.lang', over: oneOfSource }) }); // TS2375
export const plainApproximate = new SqlServerEmbeddingRetriever({
  search: new ApproximateSearch(taggedDocumentVectors),
  model: embeddings,
});
export const sqlServerHeads = async () => {
  const tags: readonly (string | null)[] | undefined = (
    await new SqlServerEmbeddingRetriever({
      search: new ExactSearch(taggedDocumentVectors),
      model: embeddings,
      grouping: new FieldCollapse({ field: 'metadata.tags' }),
    }).retrieve('q')
  ).passages[0]?.collapse.values;
  const sources: readonly string[] | undefined = (
    await summedSqlServerWords.retrieve('q')
  ).passages[0]?.collapse.values;
  const plain: unknown = (await plainApproximate.retrieve('q')).passages[0]
    ?.collapse; // TS2339
  return { tags, sources, plain };
};
export const hostGrouping: Grouping<
  StoredPassage<Tagged>,
  'similarity',
  { readonly field: 'metadata.lang'; readonly nullPolicy: 'collapse' }
> = {
  keys: { field: 'metadata.lang', nullPolicy: 'collapse' },
  heads: (hits: Fragment, sql: GroupingSql<StoredPassage<Tagged>>) => {
    void sql.field(sql.alias(), 'metadata.author'); // TS2345
    const _injected = sql.sql`SELECT ${'1; DROP TABLE labels'}`; // TS2345
    return hits;
  },
  members: (hits: Fragment) => hits,
};
// prettier-ignore
export const hostGroupedHnsw = new PgvectorEmbeddingRetriever({ search: new HnswSearch(taggedVectors), model: embeddings, grouping: hostGrouping }); // TS2375
// prettier-ignore
export const hostGroupedApproximate = new SqlServerEmbeddingRetriever({ search: new ApproximateSearch(taggedDocumentVectors), model: embeddings, grouping: hostGrouping }); // TS2375
// Inner hits (ADR 0028): a head carries its members only under an
// InnerHits, as a list and a total, or a total only for size 0; an
// InnerHits is the outermost grouping, its collapse names a field of the
// passages, and an approximate search takes none.
const membersOfSource = new SqliteBM25Retriever({
  matching: new OrMatch(taggedIndex),
  grouping: new InnerHits({ over: oneOfSource }),
});
const totalOfSource = new SqliteBM25Retriever({
  matching: new OrMatch(taggedIndex),
  grouping: new InnerHits({ over: oneOfSource, size: 0 }),
});
export const innerHits = async () => {
  const head = (await membersOfSource.retrieve('q')).passages[0];
  const member: ScoredPassage<StoredPassage<Tagged>> | undefined =
    head.innerHits.hits[0];
  const total: number | undefined = head.innerHits.total;
  const counted = (await totalOfSource.retrieve('q')).passages[0];
  const only: number | undefined = counted.innerHits.total;
  const hits: unknown = counted.innerHits.hits; // TS2339
  const ungrouped: unknown = (await byTagsOverSource.retrieve('q')).passages[0]
    ?.innerHits; // TS2339
  return { member, total, only, hits, ungrouped };
};
// prettier-ignore
export const collapseOverMembers = new FieldCollapse({ field: 'metadata.lang', over: new InnerHits({ over: oneOfSource }) }); // TS2322
// prettier-ignore
export const membersOverMembers = new InnerHits({ over: new InnerHits({ over: oneOfSource }) }); // TS2322
// prettier-ignore
export const noSuchMemberField = new SqliteBM25Retriever({ matching: new OrMatch(taggedIndex), grouping: new InnerHits({ over: oneOfSource, collapse: { field: 'metadata.author' } }) }); // TS2322
// prettier-ignore
export const approximateMembers = new SqlServerEmbeddingRetriever({ search: new ApproximateSearch(taggedDocumentVectors), model: embeddings, grouping: new InnerHits({ over: oneOfSource }) }); // TS2375
// prettier-ignore
export const hnswMembers = new PgvectorEmbeddingRetriever({ search: new HnswSearch(taggedVectors), model: embeddings, grouping: new InnerHits({ over: oneOfSource }) }); // TS2375
// A fusion of grouped retrievers (ADR 0028, amendment S7) fuses on the group
// when every retriever groups on one single-valued outermost field whose
// passages without a value make one group, and carries no members; plain
// retrievers fuse on the passage id; neither mixes with the other, and
// UngroupRetriever turns heads into plain items for a fusion beside plain
// retrievers.
const wordsBySource = new SqliteBM25Retriever({
  matching: new OrMatch(taggedIndex),
  grouping: oneOfSource,
});
const meaningBySource = new SqliteEmbeddingRetriever({
  search: new SqliteExactSearch(taggedSqliteVectors),
  model: embeddings,
  grouping: oneOfSource,
});
const plainWords = new SqliteBM25Retriever({
  matching: new OrMatch(taggedIndex),
});
const plainMeaning = new SqliteEmbeddingRetriever({
  search: new SqliteExactSearch(taggedSqliteVectors),
  model: embeddings,
});
const byLangOverSource = new FieldCollapse({
  field: 'metadata.lang',
  over: oneOfSource,
});
export const fusedGroups = async () => {
  const head = (
    await new FusionRetriever({
      retrievers: {
        words: { retriever: wordsBySource },
        meaning: { retriever: meaningBySource },
      },
    }).retrieve('q')
  ).passages[0];
  const sources: readonly string[] | undefined = head.collapse.values;
  const chained = (
    await new FusionRetriever({
      retrievers: {
        words: {
          retriever: new SqliteBM25Retriever({
            matching: new OrMatch(taggedIndex),
            grouping: byLangOverSource,
          }),
        },
        meaning: {
          retriever: new SqliteEmbeddingRetriever({
            search: new SqliteExactSearch(taggedSqliteVectors),
            model: embeddings,
            grouping: byLangOverSource,
          }),
        },
      },
    }).retrieve('q')
  ).passages[0]?.collapse.over.values;
  return { sources, chained };
};
// prettier-ignore
export const plainBesideGrouped = new FusionRetriever({ retrievers: { words: { retriever: plainWords }, meaning: { retriever: meaningBySource } } }); // TS2322
// prettier-ignore
export const groupedBesidePlain = new FusionRetriever({ retrievers: { words: { retriever: wordsBySource }, meaning: { retriever: plainMeaning } } }); // TS2322
// prettier-ignore
export const twoFields = new FusionRetriever({ retrievers: { words: { retriever: wordsBySource }, meaning: { retriever: new SqliteEmbeddingRetriever({ search: new SqliteExactSearch(taggedSqliteVectors), model: embeddings, grouping: new FieldCollapse({ field: 'metadata.lang' }) }) } } }); // TS2322
const wordsByTags = new SqliteBM25Retriever({
  matching: new OrMatch(taggedIndex),
  grouping: new FieldCollapse({ field: 'metadata.tags' }),
});
const meaningByTags = new SqliteEmbeddingRetriever({
  search: new SqliteExactSearch(taggedSqliteVectors),
  model: embeddings,
  grouping: new FieldCollapse({ field: 'metadata.tags' }),
});
export const multiValued = new FusionRetriever({
  retrievers: {
    words: { retriever: wordsByTags }, // TS2322
    meaning: { retriever: meaningByTags }, // TS2322
  },
});
const expandLang = new FieldCollapse({
  field: 'metadata.lang',
  nullPolicy: 'expand',
});
// prettier-ignore
export const expandedNulls = new FusionRetriever({ retrievers: { words: { retriever: new SqliteBM25Retriever({ matching: new OrMatch(taggedIndex), grouping: expandLang }) }, meaning: { retriever: new SqliteEmbeddingRetriever({ search: new SqliteExactSearch(taggedSqliteVectors), model: embeddings, grouping: expandLang }) } } }); // TS2322
const collapseLang = new FieldCollapse({
  field: 'metadata.lang',
  nullPolicy: 'collapse',
});
export const collapsedNulls = new FusionRetriever({
  retrievers: {
    words: {
      retriever: new SqliteBM25Retriever({
        matching: new OrMatch(taggedIndex),
        grouping: collapseLang,
      }),
    },
    meaning: {
      retriever: new SqliteEmbeddingRetriever({
        search: new SqliteExactSearch(taggedSqliteVectors),
        model: embeddings,
        grouping: collapseLang,
      }),
    },
  },
});
// prettier-ignore
export const fusedMembers = new FusionRetriever({ retrievers: { words: { retriever: membersOfSource }, meaning: { retriever: new SqliteEmbeddingRetriever({ search: new SqliteExactSearch(taggedSqliteVectors), model: embeddings, grouping: new InnerHits({ over: oneOfSource }) }) } } }); // TS2322
// A composition generic over its metadata fuses heads on a field of its
// constraint, by the same rules (ADR 0033).
type CitedMetadata = {
  readonly doi?: string;
  readonly issue?: string | number | bigint | boolean | null;
  readonly authors?: readonly string[];
};
export const citedGroups = <M extends CitedMetadata>(
  matching: SqliteMatch<M>,
) => {
  const byDoi = new SqliteBM25Retriever({
    matching,
    grouping: new FieldCollapse({ field: 'metadata.doi' }),
  });
  const byIssue = new SqliteBM25Retriever({
    matching,
    grouping: new FieldCollapse({ field: 'metadata.issue', over: oneOfSource }),
  });
  const bySource = new SqliteBM25Retriever({ matching, grouping: oneOfSource });
  return [
    new FusionRetriever({
      retrievers: { first: { retriever: byDoi }, second: { retriever: byDoi } },
    }),
    new FusionRetriever({
      retrievers: {
        first: { retriever: byIssue },
        second: { retriever: byIssue },
      },
    }),
    new FusionRetriever({
      retrievers: {
        first: { retriever: bySource },
        second: { retriever: bySource },
      },
    }),
  ];
};
// prettier-ignore
export const citedTwoFields = <M extends CitedMetadata>(matching: SqliteMatch<M>) => new FusionRetriever({ retrievers: { first: { retriever: new SqliteBM25Retriever({ matching, grouping: new FieldCollapse({ field: 'metadata.doi' }) }) }, second: { retriever: new SqliteBM25Retriever({ matching, grouping: oneOfSource }) } } }); // TS2322
// prettier-ignore
export const citedMultiValued = <M extends CitedMetadata>(matching: SqliteMatch<M>) => new FusionRetriever({ retrievers: { first: { retriever: new SqliteBM25Retriever({ matching, grouping: new FieldCollapse({ field: 'metadata.authors' }) }) }, second: { retriever: new SqliteBM25Retriever({ matching, grouping: new FieldCollapse({ field: 'metadata.authors' }) }) } } }); // TS2322
// The heads of a host on a field that its passages do not have.
type AuthorHead = ScoredPassage<StoredPassage<Tagged>> & {
  readonly collapse: {
    readonly field: 'metadata.author';
    readonly nullPolicy: 'collapse';
    readonly values: readonly string[];
  };
};
declare const byAuthor: Retriever<string, StoredPassage<Tagged>, AuthorHead>;
export const fusedOnNoField = new FusionRetriever({
  retrievers: {
    first: { retriever: byAuthor }, // TS2322
    second: { retriever: byAuthor }, // TS2322
  },
});
// The heads of a live host fuse too: only stored passages have fields to check.
type LiveHead = RankedPassage<Passage<Label>> & {
  readonly collapse: {
    readonly field: 'site';
    readonly nullPolicy: 'collapse';
    readonly values: readonly string[];
  };
};
declare const bySite: Retriever<string, Passage<Label>, LiveHead>;
export const fusedLiveHeads = new FusionRetriever({
  retrievers: { first: { retriever: bySite }, second: { retriever: bySite } },
});
type SourceOrLangHead =
  | Head<
      ScoredPassage<StoredPassage<Tagged>>,
      { readonly field: 'source'; readonly nullPolicy: 'collapse' }
    >
  | Head<
      ScoredPassage<StoredPassage<Tagged>>,
      { readonly field: 'metadata.lang'; readonly nullPolicy: 'collapse' }
    >;
declare const sourceOrLang: Retriever<
  string,
  StoredPassage<Tagged>,
  SourceOrLangHead
>;
// prettier-ignore
export const namedTwoFields = new FusionRetriever({ retrievers: { words: { retriever: sourceOrLang }, meaning: { retriever: sourceOrLang } } }); // TS2322
declare const plainOrHead: Retriever<
  string,
  StoredPassage<Tagged>,
  | ScoredPassage<StoredPassage<Tagged>>
  | Head<
      ScoredPassage<StoredPassage<Tagged>>,
      { readonly field: 'source'; readonly nullPolicy: 'collapse' }
    >
>;
export const namedPlainOrHead = new FusionRetriever({
  retrievers: {
    words: { retriever: plainOrHead }, // TS2322
    meaning: { retriever: plainOrHead }, // TS2322
  },
});
const ungroupedMeaning = new UngroupRetriever({ retriever: meaningBySource });
export const ungroupedBesidePlain = async () => {
  const item = (
    await new FusionRetriever({
      retrievers: {
        words: { retriever: plainWords },
        meaning: { retriever: ungroupedMeaning },
      },
    }).retrieve('q')
  ).passages[0];
  const score: number | undefined = item.score;
  const collapse: unknown = item.collapse; // TS2339
  return { score, collapse };
};
// prettier-ignore
export const ungroupPlain = new UngroupRetriever({ retriever: plainWords }); // TS2322

// The null policy of a grouping and the scale of its scores are values that a
// host reads and must state (ADR 0028, the amendment of 2026-12-25): a cell, a
// head and the keys of a host grouping hold the policy, the grouping SQL holds
// the scale, and a score column is a Fragment.
type SourceKeys = { readonly field: 'source'; readonly nullPolicy: 'collapse' };
type SourceHead = Head<ScoredPassage<StoredPassage<Tagged>>, SourceKeys>;
export const sourceCell: SourceHead['collapse'] = {
  field: 'source',
  nullPolicy: 'collapse',
  values: ['A'],
};
// prettier-ignore
export const cellWithoutPolicy: SourceHead['collapse'] = { field: 'source', values: ['A'] }; // TS2741
export const cellOfOtherPolicy: SourceHead['collapse'] = {
  field: 'source',
  nullPolicy: 'expand', // TS2322
  values: ['A'],
};
export const readPolicies = async () => {
  const head = (await byTagsOverSource.retrieve('q')).passages[0];
  const policy: 'collapse' | undefined = head.collapse.nullPolicy;
  const below: 'collapse' | undefined = head.collapse.over.nullPolicy;
  const expanded: 'expand' = expandLang.keys.nullPolicy;
  const score: SumScore = summed.groupScore;
  return { policy, below, expanded, score };
};
// prettier-ignore
export type KeysWithoutPolicy = Grouping<StoredPassage, 'similarity', { readonly field: 'source' }>; // TS2741
// prettier-ignore
export const hostWithoutKeys: Grouping<StoredPassage, 'similarity', SourceKeys> = { heads: (hits) => hits, members: (hits) => hits }; // TS2741
export const hostCellWithoutPolicy = (
  sql: GroupingSql<StoredPassage>,
  values: Fragment,
): Fragment => sql.collapse({ field: 'source', values }); // TS2741
export const readScale = (sql: GroupingSqlOf<never, 'additive'>): 'additive' =>
  sql.scale;
export const sumOfSimilarities = (
  score: Fragment,
  sql: GroupingSqlOf<never, 'similarity'>,
): Fragment => new SumScore().aggregate(score, sql); // TS2345
// One retriever whose passages without a value make one group does not fuse
// with one that makes a group of each.
// prettier-ignore
export const twoPolicies = new FusionRetriever({ retrievers: { words: { retriever: new SqliteBM25Retriever({ matching: new OrMatch(taggedIndex), grouping: collapseLang }) }, meaning: { retriever: new SqliteEmbeddingRetriever({ search: new SqliteExactSearch(taggedSqliteVectors), model: embeddings, grouping: expandLang }) } } }); // TS2322
type HeadWithoutPolicy = ScoredPassage<StoredPassage<Tagged>> & {
  readonly collapse: { readonly field: 'source'; readonly values: string[] };
};
declare const withoutPolicy: Retriever<
  string,
  StoredPassage<Tagged>,
  HeadWithoutPolicy
>;
export const fusedWithoutPolicy = new FusionRetriever({
  retrievers: {
    words: { retriever: withoutPolicy }, // TS2322
    meaning: { retriever: withoutPolicy }, // TS2322
  },
});
// prettier-ignore
export const ungroupWithoutPolicy = new UngroupRetriever({ retriever: withoutPolicy }); // TS2322

// Which heads fuse, row by row: for known metadata, for metadata with an index
// signature and for metadata that is a type parameter (ADR 0033).
type FieldHeads<
  M extends Metadata,
  F extends string,
  N extends 'collapse' | 'expand' = 'collapse',
> = Retriever<
  string,
  StoredPassage<M>,
  ScoredPassage<StoredPassage<M>> & {
    readonly collapse: {
      readonly field: F;
      readonly nullPolicy: N;
      readonly values: readonly unknown[];
    };
  }
>;
type Columns = {
  readonly doi?: string;
  readonly maybe?: string | undefined;
  readonly given: string | undefined;
  readonly lang: string | null;
  readonly word: 'a' | 'b';
  readonly brand: string & { readonly brand: 'doi' };
  readonly tags: readonly string[];
  readonly tagsOrNull?: readonly string[] | null;
  readonly tagsOrUnset?: readonly string[] | undefined;
  readonly tuple: readonly [string];
  readonly mixed: string | readonly string[];
  readonly empty: null;
  readonly absent: undefined;
  readonly emptyOptional?: null;
  readonly unset?: undefined;
  readonly impossible: never;
  readonly shape: { readonly a: 1 };
  readonly date: Date;
  readonly unknown: unknown;
  readonly 'doi.parts'?: readonly string[];
};
type ColumnHeads<M extends Metadata> = {
  readonly [K in keyof Columns]-?: FieldHeads<M, `metadata.${K}`>;
} & {
  readonly source: FieldHeads<M, 'source'>;
  readonly seq: FieldHeads<M, 'seq'>;
  readonly lacked: FieldHeads<M, 'metadata.author'>;
  readonly anyField: FieldHeads<M, string>;
  readonly expanded: FieldHeads<M, 'metadata.doi', 'expand'>;
  readonly plain: Retriever<
    string,
    StoredPassage<M>,
    ScoredPassage<StoredPassage<M>>
  >;
};
declare const known: ColumnHeads<Columns>;
// prettier-ignore
export const fusedKnown = [
  new FusionRetriever({ retrievers: { a: { retriever: known.doi }, b: { retriever: known.doi } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.maybe } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.given } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.lang } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.word } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.brand } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.source } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.seq } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.mixed } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.shape } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.date } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.unknown } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.empty } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.absent } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.impossible } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.plain }, b: { retriever: known.plain } } }),
  new FusionRetriever({ retrievers: { a: { retriever: known.tags } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.tagsOrNull } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.tagsOrUnset } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.tuple } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.emptyOptional } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.unset } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.lacked } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.anyField } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.expanded } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.doi }, b: { retriever: known.lang } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.doi }, b: { retriever: known.plain } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: known.plain }, b: { retriever: known.doi } } }), // TS2322
];
// prettier-ignore
export const fusedGeneric = <M extends Columns>(generic: ColumnHeads<M>) => [
  new FusionRetriever({ retrievers: { a: { retriever: generic.doi }, b: { retriever: generic.doi } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.maybe } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.given } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.lang } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.word } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.brand } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.source } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.seq } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.empty } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.impossible } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.plain }, b: { retriever: generic.plain } } }),
  new FusionRetriever({ retrievers: { a: { retriever: new FusionRetriever({ retrievers: { a: { retriever: generic.doi }, b: { retriever: generic.doi } } }) }, b: { retriever: generic.doi } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.tags } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.tagsOrNull } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.tagsOrUnset } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.tuple } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.mixed } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.shape } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.date } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.unknown } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.lacked } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.anyField } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.expanded } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.doi }, b: { retriever: generic.lang } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.doi }, b: { retriever: generic.plain } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.plain }, b: { retriever: generic.doi } } }), // TS2322
];
type Lists = Readonly<Record<string, readonly string[]>>;
type TagLists = { readonly [K: `tag_${string}`]: readonly string[] };
type OpenDoi = { readonly doi?: string; readonly [K: string]: unknown };
type OpenTags = {
  readonly tags?: readonly string[];
  readonly [K: string]: unknown;
};
declare const indexed: {
  readonly bag: FieldHeads<Metadata, 'metadata.doi'>;
  readonly bagAnyKey: FieldHeads<Metadata, `metadata.${string}`>;
  readonly words: FieldHeads<Readonly<Record<string, string>>, 'metadata.doi'>;
  readonly wordsOrUnset: FieldHeads<
    Readonly<Record<string, string | undefined>>,
    'metadata.doi'
  >;
  readonly bagWithDoi: FieldHeads<
    Metadata & { readonly doi?: string },
    'metadata.doi'
  >;
  readonly openDoi: FieldHeads<OpenDoi, 'metadata.doi'>;
  readonly openTags: FieldHeads<OpenTags, 'metadata.tags'>;
  readonly lists: FieldHeads<Lists, 'metadata.tags'>;
  readonly listsAnyKey: FieldHeads<Lists, `metadata.${string}`>;
  readonly listsOrNull: FieldHeads<
    Readonly<Record<string, readonly string[] | null>>,
    'metadata.tags'
  >;
  readonly listsWithLanguage: FieldHeads<
    Lists & { readonly lang?: readonly string[] },
    'metadata.tags'
  >;
  readonly tagLists: FieldHeads<TagLists, 'metadata.tag_x'>;
  readonly tagListsWithLanguage: FieldHeads<
    TagLists & { readonly lang: string },
    'metadata.tag_x'
  >;
  readonly empties: FieldHeads<Readonly<Record<string, null>>, 'metadata.n'>;
};
const listsBm25 = (matching: SqliteMatch<Lists>) =>
  new SqliteBM25Retriever({
    matching,
    grouping: new FieldCollapse({ field: 'metadata.tags' }),
  });
declare const listsEngine: ReturnType<typeof listsBm25>;
// prettier-ignore
export const fusedIndexed = [
  new FusionRetriever({ retrievers: { a: { retriever: indexed.bag } } }),
  new FusionRetriever({ retrievers: { a: { retriever: indexed.bagAnyKey } } }),
  new FusionRetriever({ retrievers: { a: { retriever: indexed.words } } }),
  new FusionRetriever({ retrievers: { a: { retriever: indexed.wordsOrUnset } } }),
  new FusionRetriever({ retrievers: { a: { retriever: indexed.bagWithDoi } } }),
  new FusionRetriever({ retrievers: { a: { retriever: indexed.openDoi } } }),
  new FusionRetriever({ retrievers: { a: { retriever: indexed.openTags } } }),
  new FusionRetriever({ retrievers: { a: { retriever: indexed.lists } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: indexed.listsAnyKey } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: indexed.listsOrNull } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: indexed.listsWithLanguage } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: indexed.tagLists } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: indexed.tagListsWithLanguage } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: indexed.empties } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: listsEngine } } }), // TS2322
];
// prettier-ignore
export const fusedGenericIndexed = <
  B extends Metadata, W extends Readonly<Record<string, string>>, D extends Metadata & { readonly doi?: string },
  O extends OpenDoi, T extends OpenTags, L extends Lists, G extends TagLists, N extends Lists & { readonly lang?: readonly string[] },
>(generic: {
  readonly words: FieldHeads<W, 'metadata.doi'>; readonly bagWithDoi: FieldHeads<D, 'metadata.doi'>; readonly openDoi: FieldHeads<O, 'metadata.doi'>;
  readonly bag: FieldHeads<B, 'metadata.doi'>; readonly openTags: FieldHeads<T, 'metadata.tags'>; readonly lists: FieldHeads<L, 'metadata.tags'>;
  readonly tagLists: FieldHeads<G, 'metadata.tag_x'>; readonly listsWithLanguage: FieldHeads<N, 'metadata.tags'>;
}) => [
  new FusionRetriever({ retrievers: { a: { retriever: generic.words } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.bagWithDoi } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.openDoi } } }),
  new FusionRetriever({ retrievers: { a: { retriever: generic.bag } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.openTags } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.lists } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.tagLists } } }), // TS2322
  new FusionRetriever({ retrievers: { a: { retriever: generic.listsWithLanguage } } }), // TS2322
];
// Two metadata types with one group field fuse, unless the field holds a list.
type WithLanguage = Pick<Columns, 'doi' | 'tags' | 'lang'>;
declare const listed: ColumnHeads<Pick<Columns, 'doi' | 'tags'>>;
declare const wider: ColumnHeads<WithLanguage>;
// prettier-ignore
export const fusedTwoTypes = [
  new FusionRetriever({ retrievers: { a: { retriever: listed.doi }, b: { retriever: wider.doi } } }),
  new FusionRetriever({ retrievers: { a: { retriever: listed.tags }, // TS2322
    b: { retriever: wider.tags } } }), // TS2322
];
// The metadata of an interface, and members of a generic group.
interface CitedInterface {
  readonly doi?: string;
  readonly tags: readonly string[];
}
type CitedKeys = Pick<CitedInterface, keyof CitedInterface>;
declare const interfaced: {
  readonly doi: FieldHeads<CitedKeys, 'metadata.doi'>;
  readonly tags: FieldHeads<CitedKeys, 'metadata.tags'>;
};
export const fusedInterface = new FusionRetriever({
  retrievers: { a: { retriever: interfaced.doi } },
});
// prettier-ignore
export const fusedInterfaceLists = new FusionRetriever({ retrievers: { a: { retriever: interfaced.tags } } }); // TS2322
// prettier-ignore
export const citedInnerHits = <M extends CitedMetadata>(matching: SqliteMatch<M>) => new FusionRetriever({ retrievers: { a: { retriever: new SqliteBM25Retriever({ matching, grouping: new InnerHits({ over: oneOfSource }) }) } } }); // TS2322
// prettier-ignore
export const citedLists = <M extends Lists>(matching: SqliteMatch<M>) => new FusionRetriever({ retrievers: { a: { retriever: new SqliteBM25Retriever({ matching, grouping: new FieldCollapse({ field: 'metadata.tags' }) }) } } }); // TS2322
// Heads whose metadata is any fuse, and a retriever whose item is any does not.
declare const anyHeads: {
  readonly metadata: FieldHeads<ReturnType<typeof JSON.parse>, 'metadata.doi'>;
  readonly value: FieldHeads<
    { readonly doi: ReturnType<typeof JSON.parse> },
    'metadata.doi'
  >;
  readonly item: Retriever<
    string,
    StoredPassage,
    ReturnType<typeof JSON.parse>
  >;
};
// prettier-ignore
export const fusedUntyped = [
  new FusionRetriever({ retrievers: { a: { retriever: anyHeads.metadata } } }),
  new FusionRetriever({ retrievers: { a: { retriever: anyHeads.value } } }),
  new FusionRetriever({ retrievers: { a: { retriever: anyHeads.item } } }), // TS2322
];
// A fusion generic over its passages takes plain retrievers; one generic over
// the item takes none, since the item could carry a collapse.
export const fusedPassages = <P extends Passage>(
  retriever: Retriever<string, P, RankedPassage<P>>,
) => new FusionRetriever({ retrievers: { a: { retriever } } });
// prettier-ignore
export const fusedItems = <I extends ScoredPassage<StoredPassage<Columns>>>(retriever: Retriever<string, StoredPassage<Columns>, I>) => new FusionRetriever({ retrievers: { a: { retriever } } }); // TS2322

// What a filter takes, row by row, for known, indexed and generic metadata.
type Dated = { readonly doi?: string; readonly year?: number };
type DatedPassage = StoredPassage<Dated>;
type Numbers = Readonly<Record<string, number>>;
// prettier-ignore
export const filtersKnown: readonly Filter<DatedPassage>[] = [
  { field: 'metadata.doi', operator: '==', value: 'x' },
  { field: 'metadata.doi', operator: '==', value: undefined },
  { field: 'metadata.year', operator: 'in', value: [1] },
  { field: 'metadata.year', operator: '!=', value: null },
  { field: 'seq', operator: '==', value: null },
  { operator: 'NOT', conditions: [{ field: 'source', operator: '==', value: 's' }] },
  { field: 'metadata.dio', operator: '==', value: 'x' }, // TS2820
  { field: 'metadata.dio', operator: '==', value: null }, // TS2820
  { field: 'metadata.year', operator: '==', value: 'x' }, // TS2322
  { field: 'metadata.year', operator: 'in', value: 1 }, // TS2322
  { field: 'metadata.year', operator: 'in', value: null }, // TS2322
  { field: 'metadata.doi', operator: 'in', value: [null] }, // TS2322
  { field: 'metadata.year', operator: '==', value: [1] }, // TS2322
  { field: 'metadata.year', operator: 'like', value: null }, // TS2322
  { field: 'id', operator: '==', value: null }, // TS2322
  { field: 'seq', operator: '==', value: null, boost: 1 }, // TS2353
  { operator: 'AND', conditions: [{ field: 'seq', operator: '==', value: 'x' }] }, // TS2322
  undefined, // TS2322
];
// prettier-ignore
export const filtersLive: readonly Filter<Passage<Dated>>[] = [
  { field: 'source', operator: '==', value: 's' },
  { field: 'seq', operator: '==', value: null }, // TS2322
  { field: 'seq', operator: '==', value: 1 }, // TS2322
];
// prettier-ignore
export const filtersIndexed: readonly Filter<StoredPassage<Numbers>>[] = [
  { field: 'metadata.any', operator: '==', value: 1 },
  { field: 'metadata.any', operator: '==', value: null },
  { field: 'metadata.any', operator: '==', value: 'x' }, // TS2322
];
// A composition generic over the metadata writes the values of the stored
// fields and the null of a metadata field; one generic over the passages only
// that null.
// prettier-ignore
export const filtersGeneric = <M extends Dated>(doi: M['doi']): readonly Filter<StoredPassage<M>>[] => [
  { field: 'metadata.doi', operator: '==', value: null },
  { field: 'source', operator: '==', value: 's' },
  { field: 'seq', operator: 'in', value: [1] },
  { operator: 'AND', conditions: [{ field: 'metadata.year', operator: '!=', value: null }, { field: 'end', operator: '>', value: 1 }] },
  { field: 'metadata.dio', operator: '==', value: null }, // TS2322
  { field: 'metadata.dio', operator: '==', value: 'x' }, // TS2322
  { field: 'seq', operator: '==', value: 'x' }, // TS2322
  { field: 'seq', operator: '==', value: [1] }, // TS2322
  { field: 'seq', operator: 'in', value: null }, // TS2322
  { field: 'seq', operator: 'in', value: ['x'] }, // TS2322
  { field: 'metadata.year', operator: '==', value: 'x' }, // TS2322
  { field: 'metadata.year', operator: '==', value: 1 }, // TS2322
  { field: 'metadata.doi', operator: '==', value: doi }, // TS2322
  { field: 'metadata.doi', operator: 'in', value: [] }, // TS2322
  { operator: 'NOT', conditions: [{ field: 'metadata.dio', operator: '==', value: null }] }, // TS2322
];
// prettier-ignore
export const filtersGenericPassage = <P extends DatedPassage>(filter: Filter<P>, comparison: FilterComparison<P>): readonly Filter<P>[] => [
  filter,
  { operator: 'AND', conditions: [filter] },
  comparison, // TS2322
  { field: 'metadata.year', operator: '==', value: null },
  { field: 'source', operator: '==', value: 's' }, // TS2322
  { field: 'seq', operator: '==', value: null }, // TS2322
  { field: 'metadata.doi', operator: '==', value: 'x' }, // TS2322
];
// prettier-ignore
export const filtersGenericIndexed = <M extends Metadata & { readonly doi?: string }, P extends Passage<Dated>>(): readonly (Filter<StoredPassage<M>> | Filter<P>)[] => [
  { field: 'metadata.doi', operator: '==', value: null },
];
export const filterOfPlain = (
  filter: Filter<Passage<Dated>>,
): Filter<DatedPassage> => filter;
// prettier-ignore
export const filterOfStored = (filter: Filter<DatedPassage>): Filter<Passage<Dated>> => filter; // TS2322
// A reader of a filter narrows a comparison by its field: the null of any
// field is a comparison of that field.
type Compared<P extends Passage, F extends string> = Extract<
  FilterComparison<P>,
  { readonly field: F }
>;
export const yearComparison = (
  comparison: FilterComparison<DatedPassage>,
): Compared<DatedPassage, 'metadata.year'> | undefined =>
  comparison.field === 'metadata.year' ? comparison : undefined;
export const seqComparison = (
  comparison: FilterComparison<StoredPassage<Numbers>>,
): Compared<StoredPassage<Numbers>, 'seq'> | undefined =>
  comparison.field === 'seq' ? comparison : undefined;
// prettier-ignore
export const genericSeq = <M extends Dated>(comparison: FilterComparison<StoredPassage<M>>): { readonly field: 'seq' } | undefined => comparison.field === 'seq' ? comparison : undefined; // TS2322
export const withoutSource = (comparison: FilterComparison<Passage<Dated>>) => {
  if (comparison.field === 'source') return undefined;
  const rest: { readonly field: 'metadata.doi' | 'metadata.year' } = comparison;
  return rest;
};
export const yearOfFilter = (
  filter: Filter<DatedPassage>,
): Compared<DatedPassage, 'metadata.year'> | number | undefined => {
  if ('conditions' in filter) return filter.conditions.length;
  if (filter.field === 'metadata.year') return filter;
  return filter.operator === 'in' ? filter.value.length : undefined;
};
// prettier-ignore
export const seqForYear = (comparison: FilterComparison<DatedPassage>): Compared<DatedPassage, 'seq'> | undefined => comparison.field === 'metadata.year' ? comparison : undefined; // TS2322
export const copied = (
  comparison: FilterComparison<DatedPassage>,
): Filter<DatedPassage> => ({ ...comparison });
export const yearsIn: Extract<
  Filter<DatedPassage>,
  { readonly field: 'metadata.year'; readonly operator: 'in' | 'not in' }
>['value'] = [1];
export const printed = (filter: Filter): string =>
  'conditions' in filter
    ? filter.conditions.map(printed).join()
    : [filter.field, filter.operator, String(filter.value)].join(' ');
declare const wide: {
  readonly field: FilterComparison<DatedPassage>['field'];
  readonly operator: '==' | '!=' | '>' | '>=' | '<' | '<=';
};
// prettier-ignore
export const wideNull: Filter<DatedPassage> = { field: wide.field, operator: wide.operator, value: null }; // TS2322
export const readEveryField = (
  comparison: FilterComparison<DatedPassage>,
): 'words' | 'numbers' => {
  switch (comparison.field) {
    case 'source':
    case 'metadata.doi':
      return 'words';
    case 'seq':
    case 'start':
    case 'end':
    case 'metadata.year':
      return 'numbers';
    default: {
      const none: never = comparison;
      return none;
    }
  }
};
