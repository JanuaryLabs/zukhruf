import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { test } from '@testrig/parameterized';
import { MockLanguageModelV4, MockRerankingModelV4 } from 'ai/test';

import { Latch } from '@zukhruf/async';
import { open } from '@zukhruf/sqlite-open';
import { Vector } from '@zukhruf/vectors';
import { install, toSql } from '@zukhruf/vectors/sqlite';

import {
  ContextWindow,
  EmbeddingRerankRetriever,
  FieldCollapse,
  type Fusion,
  type FusionInput,
  FusionRetriever,
  type GroupedPassage,
  HydeRetriever,
  MultiQueryRetriever,
  NoRetrieverAnsweredError,
  type Passage,
  type PassageStore,
  PostprocessingRetriever,
  type Postprocessor,
  type QueryType,
  RankFusion,
  type RankedDoc,
  RerankRetriever,
  type Rescored,
  type Retriever,
  RetrieverUnavailableError,
  type ScoreDoc,
  ScoreFusion,
  type ScoredPassage,
  type StoredPassage,
  UngroupRetriever,
  distributionBased,
  isUnavailableError,
  max,
  minMax,
  none,
  sum,
} from './index.ts';
import {
  AndMatch,
  CommonTermsMatch,
  OrMatch,
  SqliteBM25Retriever,
  SqliteEmbeddingRetriever,
  SqliteExactSearch,
  SqliteKeywordIndex,
  SqlitePassageStore,
  SqlitePassageVectors,
} from './sqlite.ts';
import { aloneAndPostprocessed } from './testing/alone-and-postprocessed.ts';
import { embeddingModel } from './testing/embedding-model.ts';
import { writeKeywordContract } from './testing/keyword-contract.ts';
import { LiveRetriever } from './testing/live-retriever.ts';
import {
  type EntrezQueryBundle,
  RecordingRetriever,
} from './testing/recording-retriever.ts';
import { scores } from './testing/scores.ts';
import { SourceRefusedError } from './testing/source-refused-error.ts';
import { stopsWhenReleased } from './testing/stops-when-released.ts';

type Row = {
  readonly id: string;
  readonly text: string;
  readonly vector: readonly number[];
  readonly product?: string;
};

// The passage contract as elt writes it: the passages, an FTS5 keyword index
// with a keywords table as its external content, as ADR 0004 has it, and
// the passage vectors.
function contract(rows: readonly Row[]): DatabaseSync {
  const database = open(':memory:', { allowExtension: true });
  install(database);
  writeKeywordContract(
    database,
    rows.map(({ id, text, product }) => ({
      id,
      text,
      product: product ?? 'a',
    })),
  );
  database.exec(
    'CREATE TABLE docs_passage_vectors (id TEXT PRIMARY KEY, vector BLOB NOT NULL, model TEXT NOT NULL) STRICT',
  );
  const vector = database.prepare(
    `INSERT INTO docs_passage_vectors VALUES (?, ?, 'test/mini (4 dimensions)')`,
  );
  for (const row of rows) vector.run(row.id, toSql(Vector.from(row.vector)));
  return database;
}

// The keyword search ranks kw before both; the vector search ranks vec,
// both, kw, far, with cosines 1, 0.5, 0 and -1 to the query [1, 0, 0, 0].
const rows: readonly Row[] = [
  { id: 'kw', text: 'rotate key key key', vector: [0, 1, 0, 0] },
  { id: 'both', text: 'rotate the signing key', vector: [1, 1, 1, 1] },
  { id: 'vec', text: 'unrelated words', vector: [1, 0, 0, 0] },
  { id: 'far', text: 'nothing here', vector: [-1, 0, 0, 0] },
];

// The one query of these tests has the vector [1, 0, 0, 0].
const model = (signals: (AbortSignal | undefined)[]) =>
  embeddingModel({ 'rotate key': [1, 0, 0, 0] }, { signals });

const keywords = (database: DatabaseSync) =>
  new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });

const retrievers = (
  database: DatabaseSync,
  signals: (AbortSignal | undefined)[] = [],
) => ({
  keywords: { retriever: keywords(database) },
  meaning: {
    retriever: new SqliteEmbeddingRetriever({
      search: new SqliteExactSearch(
        new SqlitePassageVectors({
          store: new SqlitePassageStore({
            database,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: model(signals),
    }),
  },
});

// A host adapter whose source refuses the call throws the host's own error,
// whose class it lists in `unavailable` (ADR 0037).
const unavailable = (error: SourceRefusedError): Retriever => ({
  unavailable: [SourceRefusedError],
  retrieve: () => Promise.reject(error),
});

test('a FusionRetriever refuses a record of no retriever and a name that holds the path separator ":", by type for a literal record and at construction for a record typed by string', () => {
  // Arrange
  using database = contract(rows);
  const empty: Readonly<Record<string, { readonly retriever: Retriever }>> = {};
  const nested: Readonly<Record<string, { readonly retriever: Retriever }>> = {
    keywords: { retriever: keywords(database) },
    'labels:dailymed': { retriever: keywords(database) },
  };

  // Act and Assert
  assert.throws(() => new FusionRetriever({ retrievers: empty }), {
    name: 'RangeError',
    message: 'A FusionRetriever takes at least one retriever',
  });
  assert.throws(() => new FusionRetriever({ retrievers: nested }), {
    name: 'RangeError',
    message:
      "A retriever's name holds no ':', the separator of a nested failure's path: labels:dailymed",
  });
  // Each line after a directive is a compile error, which the typecheck
  // target proves; the function never runs.
  const refused = () => [
    // @ts-expect-error: a fusion takes at least one retriever
    new FusionRetriever({ retrievers: {} }),
    new FusionRetriever({
      retrievers: {
        keywords: { retriever: keywords(database) },
        // @ts-expect-error: ':' separates the names of a nested failure
        'labels:dailymed': { retriever: keywords(database) },
      },
    }),
  ];
  assert.equal(typeof refused, 'function');
});

test('each retriever takes its weight in its entry, 1 when absent', async () => {
  // Arrange
  using database = contract(rows);
  const { keywords, meaning } = retrievers(database);
  const retriever = new FusionRetriever({
    retrievers: { keywords, meaning: { ...meaning, weight: 3 } },
  });

  // Act
  const results = (await retriever.retrieve('rotate key')).passages;

  // Assert: keywords [kw, both] at weight 1, meaning [vec, both, kw, far] at
  // weight 3.
  //   both = 1 / 62 + 3 / 62 = 0.064516
  //   kw   = 1 / 61 + 3 / 63 = 0.064012
  //   vec  =          3 / 61 = 0.049180
  //   far  =          3 / 64 = 0.046875
  assert.deepEqual(scores(results), [
    ['both', 1 / 62 + 3 / 62],
    ['kw', 1 / 61 + 3 / 63],
    ['vec', 3 / 61],
    ['far', 3 / 64],
  ]);
});

test('a retriever that throws an error of a class in its unavailable list is left out and named in failures, and the others still answer (#5582)', async () => {
  // Arrange
  using database = contract(rows);
  const down = new SourceRefusedError(503);
  const retriever = new FusionRetriever({
    retrievers: {
      web: { retriever: unavailable(down) },
      keywords: { retriever: keywords(database) },
    },
  });

  // Act
  const result = await retriever.retrieve('rotate key');

  // Assert: the keyword list alone, [kw, both].
  assert.deepEqual(scores(result.passages), [
    ['kw', 1 / 61],
    ['both', 1 / 62],
  ]);
  assert.deepEqual([...result.failures], [['web', down]]);
});

test("failures holds the host's own error, whose fields a reader gets by instanceof, also when the retriever lists the abstract family of the error", async () => {
  // Arrange: a host with two kinds of a source that did not answer.
  abstract class SourceError extends Error {
    abstract override readonly name: 'ThrottledError' | 'RefusedError';
  }
  class ThrottledError extends SourceError {
    override readonly name = 'ThrottledError';
    readonly retryAfter: number;
    constructor(retryAfter: number) {
      super(`The source asks to wait ${retryAfter} ms`);
      this.retryAfter = retryAfter;
    }
  }
  const throttled = new ThrottledError(5000);
  const retriever = new FusionRetriever({
    retrievers: {
      pubmed: {
        retriever: {
          unavailable: [SourceError],
          retrieve: () => Promise.reject(throttled),
        },
      },
      web: { retriever: new LiveRetriever(['web-1']) },
    },
  });

  // Act
  const { passages, failures } = await retriever.retrieve('rotate key');

  // Assert
  assert.deepEqual(scores(passages), [['web-1', 1 / 61]]);
  const failure = failures.get('pubmed');
  assert.ok(failure instanceof ThrottledError);
  assert.equal(failure, throttled);
  assert.equal(failure.retryAfter, 5000);
});

test('an error that only another retriever of the fusion declares is a bug of the one that threw it, in a nested fusion too: the call rejects with it', async () => {
  // Arrange: `forgetful` throws the error and does not list its class.
  const down = new SourceRefusedError(503);
  const inner = new FusionRetriever({
    retrievers: {
      declared: { retriever: unavailable(new SourceRefusedError(429)) },
      forgetful: {
        retriever: { unavailable: [], retrieve: () => Promise.reject(down) },
      },
    },
  });
  const outer = new FusionRetriever({
    retrievers: {
      inner: { retriever: inner },
      web: { retriever: new LiveRetriever(['web-1']) },
    },
  });

  // Act and Assert
  await assert.rejects(inner.retrieve('rotate key'), (error) => error === down);
  await assert.rejects(outer.retrieve('rotate key'), (error) => error === down);
});

/** A language model that gives a text that HyDE and multi-query can both use. */
const writer = () =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: '{"queries":["revoke token"]}' }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: {
          total: 1,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: 1, text: undefined, reasoning: undefined },
      },
      warnings: [],
    }),
  });

void test.each(
  [
    [
      'RerankRetriever',
      (retriever: Retriever): Retriever =>
        new RerankRetriever({ retriever, model: new MockRerankingModelV4() }),
    ],
    [
      'EmbeddingRerankRetriever',
      (retriever: Retriever): Retriever =>
        new EmbeddingRerankRetriever({ retriever, model: model([]) }),
    ],
    [
      'PostprocessingRetriever',
      (retriever: Retriever): Retriever =>
        new PostprocessingRetriever({ retriever, postprocessors: [] }),
    ],
    [
      'HydeRetriever',
      (retriever: Retriever): Retriever =>
        new HydeRetriever({ retriever, model: writer() }),
    ],
    [
      'MultiQueryRetriever',
      (retriever: Retriever): Retriever =>
        new MultiQueryRetriever({ retriever, model: writer() }),
    ],
  ] as const,
  ([name, over]) =>
    test(`a ${name} declares the errors that its retriever declares, so a fusion leaves it out when that retriever is unavailable`, async () => {
      // Arrange
      const down = new SourceRefusedError(503);
      const retriever = new FusionRetriever({
        retrievers: {
          composed: { retriever: over(unavailable(down)) },
          web: { retriever: new LiveRetriever(['web-1']) },
        },
      });

      // Act
      const { passages, failures } = await retriever.retrieve('rotate key');

      // Assert
      assert.deepEqual(scores(passages), [['web-1', 1 / 61]]);
      assert.deepEqual([...failures], [['composed', down]]);
    }),
);

test('a host postprocessor whose service is down leaves its retriever out of a fusion when it declares the error, and rejects the fusion when it does not', async () => {
  // Arrange
  const down = new SourceRefusedError(503);
  const screenedBy = (postprocessor: Postprocessor) =>
    new FusionRetriever({
      retrievers: {
        screened: {
          retriever: new PostprocessingRetriever({
            retriever: new LiveRetriever(['paper-1']),
            postprocessors: [postprocessor],
          }),
        },
        web: { retriever: new LiveRetriever(['web-1']) },
      },
    });
  const postprocess = () => Promise.reject(down);
  const declared = screenedBy({
    unavailable: [SourceRefusedError],
    postprocess,
  });
  const undeclared = screenedBy({ unavailable: [], postprocess });

  // Act
  const { passages, failures } = await declared.retrieve('rotate key');

  // Assert
  assert.deepEqual(scores(passages), [['web-1', 1 / 61]]);
  assert.deepEqual([...failures], [['screened', down]]);
  await assert.rejects(
    undeclared.retrieve('rotate key'),
    (error) => error === down,
  );
});

test('a ContextWindow declares the errors that its store declares, so a fusion leaves its retriever out when a host store is down', async () => {
  // Arrange
  const down = new SourceRefusedError(503);
  const store: PassageStore = {
    unavailable: [SourceRefusedError],
    get: () => Promise.reject(down),
    neighbours: () => Promise.reject(down),
  };
  const retriever = new FusionRetriever({
    retrievers: {
      widened: {
        retriever: new PostprocessingRetriever({
          retriever: new RecordingRetriever(['guide-1']),
          postprocessors: [new ContextWindow({ store })],
        }),
      },
      other: { retriever: new RecordingRetriever(['guide-2']) },
    },
  });

  // Act
  const { passages, failures } = await retriever.retrieve('rotate key');

  // Assert
  assert.deepEqual(scores(passages), [['guide-2', 1 / 61]]);
  assert.deepEqual([...failures], [['widened', down]]);
});

test('an UngroupRetriever declares the errors that its retriever declares', async () => {
  // Arrange
  const down = new SourceRefusedError(503);
  const grouped: Retriever<
    string,
    StoredPassage,
    GroupedPassage<StoredPassage>
  > = {
    unavailable: [SourceRefusedError],
    retrieve: () => Promise.reject(down),
  };
  const retriever = new FusionRetriever({
    retrievers: {
      composed: { retriever: new UngroupRetriever({ retriever: grouped }) },
      web: { retriever: new LiveRetriever(['web-1']) },
    },
  });

  // Act
  const { failures } = await retriever.retrieve('rotate key');

  // Assert
  assert.deepEqual([...failures], [['composed', down]]);
});

// A part of a host with no types: its author never saw the compiler's word.
const answers = async () => ({ passages: [], failures: new Map() });
// @ts-expect-error: a retriever declares `unavailable`
const bareRetriever: Retriever = { retrieve: answers };
// @ts-expect-error: a retriever declares `unavailable`
const bareGrouped: Retriever<
  string,
  StoredPassage,
  GroupedPassage<StoredPassage>
> = { retrieve: answers };
// @ts-expect-error: a postprocessor declares `unavailable`
const barePostprocessor: Postprocessor = { postprocess: async () => [] };
// @ts-expect-error: a passage store declares `unavailable`
const bareStore: PassageStore = {
  get: async () => new Map(),
  neighbours: async () => [],
};

void test.each(
  [
    [
      'The retriever web of a FusionRetriever',
      () =>
        new FusionRetriever({
          retrievers: { web: { retriever: bareRetriever } },
        }),
    ],
    [
      'The retriever of a RerankRetriever',
      () =>
        new RerankRetriever({
          retriever: bareRetriever,
          model: new MockRerankingModelV4(),
        }),
    ],
    [
      'The retriever of an EmbeddingRerankRetriever',
      () =>
        new EmbeddingRerankRetriever({
          retriever: bareRetriever,
          model: model([]),
        }),
    ],
    [
      'The retriever of a HydeRetriever',
      () => new HydeRetriever({ retriever: bareRetriever, model: writer() }),
    ],
    [
      'The retriever of a MultiQueryRetriever',
      () =>
        new MultiQueryRetriever({ retriever: bareRetriever, model: writer() }),
    ],
    [
      'The retriever of an UngroupRetriever',
      () => new UngroupRetriever({ retriever: bareGrouped }),
    ],
    [
      'The retriever of a PostprocessingRetriever',
      () =>
        new PostprocessingRetriever({
          retriever: bareRetriever,
          postprocessors: [],
        }),
    ],
    [
      'The postprocessor 1 of a PostprocessingRetriever',
      () =>
        new PostprocessingRetriever({
          retriever: new LiveRetriever([]),
          postprocessors: [barePostprocessor],
        }),
    ],
    [
      'The store of a ContextWindow',
      () => new ContextWindow({ store: bareStore }),
    ],
  ] as const,
  ([part, construct]) =>
    test(`${part} without a list of its unavailable errors, from a caller with no types, is a TypeError at construction that names it`, () => {
      // Act and Assert
      assert.throws(construct, {
        name: 'TypeError',
        message: `${part} has no list \`unavailable\` of the error classes that mean that it did not answer`,
      });
    }),
);

test('isUnavailableError tells a caller that runs a retriever itself whether that retriever declares the error', async () => {
  // Arrange
  const down = new SourceRefusedError(503);
  const web = unavailable(down);

  // Act
  const error = await web.retrieve('rotate key').then(
    () => assert.fail('the call answered'),
    (reason: unknown) => reason,
  );

  // Assert
  assert.equal(isUnavailableError(error, web), true);
  assert.equal(isUnavailableError(new TypeError('a bug'), web), false);
  assert.equal(isUnavailableError(error, new LiveRetriever([])), false);
});

test('an unavailable retriever leaves its siblings running: a sibling that answers on a later turn keeps its signal unaborted, and its passages are in the result', async () => {
  // Arrange: the sibling answers after setImmediate, when the unavailable
  // retriever has long rejected.
  const down = new SourceRefusedError(503);
  const signals: (AbortSignal | undefined)[] = [];
  const live = new LiveRetriever(['doi-1', 'doi-2']);
  const late: Retriever = {
    unavailable: [],
    retrieve: async (query, options = {}) => {
      signals.push(options.signal);
      await nextTurn();
      return live.retrieve(query, options);
    },
  };
  const retriever = new FusionRetriever({
    retrievers: {
      web: { retriever: unavailable(down) },
      late: { retriever: late },
    },
  });

  // Act
  const result = await retriever.retrieve('rotate key');

  // Assert
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, false);
  assert.deepEqual(scores(result.passages), [
    ['doi-1', 1 / 61],
    ['doi-2', 1 / 62],
  ]);
  assert.deepEqual([...result.failures], [['web', down]]);
});

test("a nested fusion's failure beside a failure of the outer fusion: each is named, the nested one by its path, outer:inner, the outer one by its name", async () => {
  // Arrange
  const pubmed = new SourceRefusedError(429);
  const web = new SourceRefusedError(503);
  const retriever = new FusionRetriever({
    retrievers: {
      literature: {
        retriever: new FusionRetriever({
          retrievers: {
            pubmed: { retriever: unavailable(pubmed) },
            crossref: { retriever: new LiveRetriever(['doi-1']) },
          },
        }),
      },
      web: { retriever: unavailable(web) },
    },
  });

  // Act
  const result = await retriever.retrieve('rotate key');

  // Assert
  assert.deepEqual(scores(result.passages), [['doi-1', 1 / 61]]);
  assert.deepEqual(
    [...result.failures],
    [
      ['literature:pubmed', pubmed],
      ['web', web],
    ],
  );
});

test('a nested fusion names each failure by its path, outer:inner, for an inner fusion that answered in part and for one where no retriever answered', async () => {
  // Arrange
  using database = contract(rows);
  const pubmed = new SourceRefusedError(429);
  const trials = new SourceRefusedError(504);
  const preprints = new SourceRefusedError(503);
  const retriever = new FusionRetriever({
    retrievers: {
      literature: {
        retriever: new FusionRetriever({
          retrievers: {
            pubmed: { retriever: unavailable(pubmed) },
            crossref: { retriever: new LiveRetriever(['doi-1']) },
          },
        }),
      },
      registries: {
        retriever: new FusionRetriever({
          retrievers: {
            trials: { retriever: unavailable(trials) },
            preprints: { retriever: unavailable(preprints) },
          },
        }),
      },
      keywords: { retriever: keywords(database) },
    },
  });

  // Act
  const result = await retriever.retrieve('rotate key');

  // Assert: literature [doi-1] and keywords [kw, both]; a tie keeps the
  // order of the lists.
  assert.deepEqual(scores(result.passages), [
    ['doi-1', 1 / 61],
    ['kw', 1 / 61],
    ['both', 1 / 62],
  ]);
  assert.deepEqual(
    [...result.failures],
    [
      ['literature:pubmed', pubmed],
      ['registries:trials', trials],
      ['registries:preprints', preprints],
    ],
  );
});

test('when no retriever answered, the call throws NoRetrieverAnsweredError, a RetrieverUnavailableError that names each failure, not an empty list', async () => {
  // Arrange
  const pubmed = new SourceRefusedError(429);
  const web = new SourceRefusedError(503);
  const retriever = new FusionRetriever({
    retrievers: {
      pubmed: { retriever: unavailable(pubmed) },
      web: { retriever: unavailable(web) },
    },
  });

  // Act
  const error = await retriever.retrieve('rotate key').then(
    () => assert.fail('the call answered'),
    (reason: unknown) => reason,
  );

  // Assert
  assert.ok(error instanceof NoRetrieverAnsweredError);
  assert.ok(error instanceof RetrieverUnavailableError);
  assert.equal(error.message, 'No retriever answered: pubmed, web');
  assert.deepEqual(
    [...error.failures],
    [
      ['pubmed', pubmed],
      ['web', web],
    ],
  );
  assert.ok(error.cause instanceof AggregateError);
  assert.deepEqual(error.cause.errors, [pubmed, web]);
});

test('an error that the retriever does not declare is a bug: it aborts the signal of every other retriever, with the bug as the reason, and the call waits until they have stopped, then rejects with the bug (#5588, #6960)', async () => {
  // Arrange: the sibling honours its signal, but stops only when released.
  const bug = new TypeError(
    "Cannot read properties of undefined (reading 'id')",
  );
  const events: string[] = [];
  const release = new Latch();
  const signals: (AbortSignal | undefined)[] = [];
  const retriever = new FusionRetriever({
    retrievers: {
      slow: {
        retriever: {
          unavailable: [],
          retrieve: (_query, options = {}) => {
            signals.push(options.signal);
            return stopsWhenReleased(options.signal, release.wait(), () => {
              events.push('sibling stopped');
            });
          },
        },
      },
      buggy: {
        retriever: { unavailable: [], retrieve: () => Promise.reject(bug) },
      },
    },
  });

  // Act
  const call = retriever.retrieve('rotate key').then(
    () => events.push('call answered'),
    (error: unknown) => {
      events.push('call rejected');
      return error;
    },
  );
  await nextTurn();
  events.push('released');
  release.open();
  const outcome = await call;

  // Assert
  assert.equal(outcome, bug);
  assert.deepEqual(events, ['released', 'sibling stopped', 'call rejected']);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, true);
  assert.equal(signals[0].reason, bug);
});

test("the caller's abort aborts the signal of every retriever with its reason, and the call waits until they have stopped, then rejects with the reason, not with an error of a retriever (#5588, #6960)", async () => {
  // Arrange: both retrievers honour their signal, but stop only when
  // released.
  const caller = new AbortController();
  const reason = new Error('the turn ended');
  const events: string[] = [];
  const release = new Latch();
  const signals: (AbortSignal | undefined)[] = [];
  const slow = (name: string): Retriever => ({
    unavailable: [],
    retrieve: (_query, options = {}) => {
      signals.push(options.signal);
      return stopsWhenReleased(options.signal, release.wait(), () => {
        events.push(`${name} stopped`);
      });
    },
  });
  const retriever = new FusionRetriever({
    retrievers: {
      keywords: { retriever: slow('keywords') },
      meaning: { retriever: slow('meaning') },
    },
  });

  // Act
  const call = retriever.retrieve('rotate key', { signal: caller.signal }).then(
    () => events.push('call answered'),
    (error: unknown) => {
      events.push('call rejected');
      return error;
    },
  );
  await nextTurn();
  caller.abort(reason);
  await nextTurn();
  events.push('released');
  release.open();
  const outcome = await call;

  // Assert
  assert.equal(outcome, reason);
  assert.deepEqual(events, [
    'released',
    'keywords stopped',
    'meaning stopped',
    'call rejected',
  ]);
  assert.equal(signals.length, 2);
  for (const signal of signals) {
    assert.equal(signal?.aborted, true);
    assert.equal(signal.reason, reason);
  }
});

test('a rankWindowSize smaller than the topK of the call is refused, as Elasticsearch refuses a rank_window_size smaller than size', async () => {
  // Arrange
  using database = contract(rows);
  const retriever = new FusionRetriever({
    retrievers: retrievers(database),
    rankWindowSize: 2,
  });

  // Act and Assert
  await assert.rejects(retriever.retrieve('rotate key', { topK: 3 }), {
    name: 'RangeError',
    message: 'The rankWindowSize 2 is smaller than the topK 3 of the call',
  });
});

test('by default the lists are fused by reciprocal rank fusion with k 60 and a weight of 1 each', async () => {
  // Arrange
  using database = contract(rows);
  const retriever = new FusionRetriever({ retrievers: retrievers(database) });

  // Act
  const results = (await retriever.retrieve('rotate key')).passages;

  // Assert: keywords [kw, both], meaning [vec, both, kw, far].
  //   kw   = 1 / 61 + 1 / 63 = 0.032266
  //   both = 1 / 62 + 1 / 62 = 0.032258
  //   vec  = 1 / 61          = 0.016393
  //   far  = 1 / 64          = 0.015625
  assert.deepEqual(scores(results), [
    ['kw', 1 / 61 + 1 / 63],
    ['both', 1 / 62 + 1 / 62],
    ['vec', 1 / 61],
    ['far', 1 / 64],
  ]);
});

test('each retriever gives rankWindowSize passages, the topK of the call when absent, and the call gives the best topK of the fused list', async () => {
  // Arrange
  using database = contract(rows);
  const windowOfTopK = new FusionRetriever({
    retrievers: retrievers(database),
  });
  const windowOfTwo = new FusionRetriever({
    retrievers: retrievers(database),
    rankWindowSize: 2,
  });

  // Act
  const fromTops = (await windowOfTopK.retrieve('rotate key', { topK: 1 }))
    .passages;
  const fromTwo = (await windowOfTwo.retrieve('rotate key', { topK: 1 }))
    .passages;

  // Assert: with one passage each, kw and vec tie at 1 / 61 and kw comes
  // first; with two each, both is second in each list: 2 / 62 > 1 / 61.
  assert.deepEqual(scores(fromTops), [['kw', 1 / 61]]);
  assert.deepEqual(scores(fromTwo), [['both', 1 / 62 + 1 / 62]]);
});

test('ten passages come back when the call gives no topK', async () => {
  // Arrange
  using database = contract(
    Array.from({ length: 12 }, (_, index) => ({
      id: `p${String(index).padStart(2, '0')}`,
      text: `rotate key ${'word '.repeat(index)}`,
      vector: [1, index, 0, 0],
    })),
  );
  const retriever = new FusionRetriever({ retrievers: retrievers(database) });

  // Act
  const results = (await retriever.retrieve('rotate key')).passages;

  // Assert: both lists rank p00 to p11 in the same order.
  assert.deepEqual(
    scores(results),
    Array.from({ length: 10 }, (_, index) => [
      `p${String(index).padStart(2, '0')}`,
      2 / (61 + index),
    ]),
  );
});

test('the filter and includeVectors of the call reach each retriever, and a passage gets the vector that one of the lists gives', async () => {
  // Arrange
  using database = contract(
    rows.map((row) => (row.id === 'both' ? { ...row, product: 'b' } : row)),
  );
  const retriever = new FusionRetriever({ retrievers: retrievers(database) });

  // Act
  const results = (
    await retriever.retrieve('rotate key', {
      filter: { field: 'metadata.product', operator: '==', value: 'a' },
      includeVectors: true,
    })
  ).passages;

  // Assert: keywords [kw], meaning [vec, kw, far]; the keyword list gives no
  // vectors, so kw has the one of the meaning list.
  assert.deepEqual(
    results.map(({ passage, score, vector }) => [passage.id, score, vector]),
    [
      ['kw', 1 / 61 + 1 / 62, [0, 1, 0, 0]],
      ['vec', 1 / 61, [1, 0, 0, 0]],
      ['far', 1 / 63, [-1, 0, 0, 0]],
    ],
  );
});

test("each retriever gets a signal that aborts when the call's signal aborts, with its reason, and an aborted signal rejects the call", async () => {
  // Arrange
  using database = contract(rows);
  const signals: (AbortSignal | undefined)[] = [];
  const both = new FusionRetriever({
    retrievers: retrievers(database, signals),
  });
  const keywordsOnly = new FusionRetriever({
    retrievers: { keywords: { retriever: keywords(database) } },
  });
  const given = new AbortController();
  const reason = new Error('the turn ended');
  const aborted = new AbortController();
  aborted.abort();

  // Act
  await both.retrieve('rotate key', { signal: given.signal });
  given.abort(reason);

  // Assert: the embedding model of the second retriever got the signal of
  // the fusion, linked to the call's, and the keyword retriever, which
  // calls no model, stops on an aborted one.
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, true);
  assert.equal(signals[0].reason, reason);
  await assert.rejects(
    keywordsOnly.retrieve('rotate key', { signal: aborted.signal }),
    { name: 'AbortError' },
  );
});

test('the fusion and the weights that the caller gives fuse the lists', async () => {
  // Arrange
  using database = contract(rows);
  const { keywords, meaning } = retrievers(database);
  const retriever = new FusionRetriever({
    retrievers: {
      keywords: { ...keywords, weight: 0.75 },
      meaning: { ...meaning, weight: 0.25 },
    },
    fusion: new ScoreFusion({ normalizer: minMax(), combination: sum() }),
  });

  // Act
  const results = (await retriever.retrieve('rotate key')).passages;

  // Assert: keywords kw 1, both 0 after min-max; meaning 1, 0.5, 0, -1
  // become vec 1, both 0.75, kw 0.5, far 0.
  //   kw   = 0.75 * 1 + 0.25 * 0.5  = 0.875
  //   vec  =            0.25 * 1    = 0.25
  //   both = 0.75 * 0 + 0.25 * 0.75 = 0.1875
  //   far  =            0.25 * 0    = 0
  assert.deepEqual(scores(results), [
    ['kw', 0.875],
    ['vec', 0.25],
    ['both', 0.1875],
    ['far', 0],
  ]);
});

test('each retriever gets the query bundle unchanged and reads its own text: the keyword search its keywords, the embedding search its query or its customEmbeddings, and a host source its own field', async () => {
  // Arrange: no passage has the words "how" or "do" of the question, so a
  // keyword search of its words finds nothing.
  using database = contract(rows);
  const embeddings = embeddingModel({
    'how do I rotate the key?': [1, 0, 0, 0],
    'A key is rotated with a new one.': [0, 1, 0, 0],
  });
  const source = new RecordingRetriever<EntrezQueryBundle>(['pmid-1']);
  const federation = new FusionRetriever({
    retrievers: {
      source: { retriever: source },
      keywords: {
        retriever: new SqliteBM25Retriever({
          matching: new AndMatch(
            new SqliteKeywordIndex({
              store: new SqlitePassageStore({
                database,
                passages: 'docs_passages',
                metadata: (columns) => columns,
              }),
              table: 'docs_passages_fts',
            }),
          ),
        }),
      },
      meaning: {
        retriever: new SqliteEmbeddingRetriever({
          search: new SqliteExactSearch(
            new SqlitePassageVectors({
              store: new SqlitePassageStore({
                database,
                passages: 'docs_passages',
                metadata: (columns) => columns,
              }),
              table: 'docs_passage_vectors',
            }),
          ),
          model: embeddings,
        }),
      },
    },
  });
  const question = {
    query: 'how do I rotate the key?',
    entrez: 'rotate AND key[Title]',
  };
  const withKeywords: EntrezQueryBundle = {
    ...question,
    keywords: ['rotate', 'key'],
  };
  const withEmbeddings: EntrezQueryBundle = {
    ...withKeywords,
    customEmbeddings: ['A key is rotated with a new one.'],
  };

  // Act
  const byKeywords = (await federation.retrieve(withKeywords)).passages;
  const byQuery = (await federation.retrieve(question)).passages;
  const byEmbeddings = (await federation.retrieve(withEmbeddings)).passages;

  // Assert
  assert.deepEqual(source.queries, [withKeywords, question, withEmbeddings]);
  assert.deepEqual(
    embeddings.doEmbedCalls.map(({ values }) => values),
    [
      ['how do I rotate the key?'],
      ['how do I rotate the key?'],
      ['A key is rotated with a new one.'],
    ],
  );
  // keywords [kw, both]; meaning of the query [vec, both, kw, far]; the
  // source [pmid-1].
  assert.deepEqual(scores(byKeywords), [
    ['kw', 1 / 61 + 1 / 63],
    ['both', 1 / 62 + 1 / 62],
    ['pmid-1', 1 / 61],
    ['vec', 1 / 61],
    ['far', 1 / 64],
  ]);
  // keywords of the words of the question []; the rest as above.
  assert.deepEqual(scores(byQuery), [
    ['pmid-1', 1 / 61],
    ['vec', 1 / 61],
    ['both', 1 / 62],
    ['kw', 1 / 63],
    ['far', 1 / 64],
  ]);
  // meaning of the custom embedding [0, 1, 0, 0]: [kw, both, far, vec].
  assert.deepEqual(scores(byEmbeddings), [
    ['kw', 1 / 61 + 1 / 61],
    ['both', 1 / 62 + 1 / 62],
    ['pmid-1', 1 / 61],
    ['far', 1 / 63],
    ['vec', 1 / 64],
  ]);
});

test('a fusion of plain retrievers takes a string as a query bundle with only query, and a fusion with a retriever that needs its own field takes neither, nor goes under MultiQueryRetriever', async () => {
  // Arrange
  using database = contract(rows);
  const plain = new FusionRetriever({ retrievers: retrievers(database) });
  const federation = new FusionRetriever({
    retrievers: {
      source: { retriever: new RecordingRetriever<EntrezQueryBundle>([]) },
      keywords: { retriever: keywords(database) },
    },
  });

  // Act
  const byString = (await plain.retrieve('rotate key')).passages;
  const byBundle = (await plain.retrieve({ query: 'rotate key' })).passages;

  // Assert
  assert.deepEqual(byString, byBundle);
  // Each line after a directive is a compile error, which the typecheck
  // target proves; the function never runs.
  const refused = () => [
    // @ts-expect-error: the source needs entrez, and a string has none
    federation.retrieve('rotate key'),
    // @ts-expect-error: the source needs entrez
    federation.retrieve({ query: 'rotate key', keywords: ['rotate'] }),
    // @ts-expect-error: keywords is a list of one or more words
    plain.retrieve({ query: 'rotate key', keywords: [] }),
    new MultiQueryRetriever({
      // @ts-expect-error: a version carries only query, so entrez is missing
      retriever: federation,
      model: new MockLanguageModelV4(),
    }),
  ];
  assert.equal(typeof refused, 'function');
});

test('a live source of order only fuses beside an engine search by reciprocal rank fusion, so its passages take their places among the scored ones (#5583); a score fusion over it does not compile (type-tests)', async () => {
  // Arrange
  using database = contract(rows);
  const byRank = new FusionRetriever({
    retrievers: {
      web: { retriever: new LiveRetriever(['web-1', 'web-2']) },
      keywords: { retriever: keywords(database) },
    },
  });

  // Act
  const ranked = (await byRank.retrieve('rotate key')).passages;

  // Assert: the keyword search ranks kw, both; each list's rank 1 gives
  // 1 / 61 and rank 2 1 / 62, and a tie keeps the order of the lists.
  assert.deepEqual(scores(ranked), [
    ['web-1', 1 / 61],
    ['kw', 1 / 61],
    ['web-2', 1 / 62],
    ['both', 1 / 62],
  ]);
});

test('a FusionRetriever whose only retriever with a weight above 0 is unavailable answers with the passages of the other retrievers, which add nothing to a score, and names the failure (#5720)', async () => {
  // Arrange
  const down = new SourceRefusedError(503);
  const retriever = new FusionRetriever({
    retrievers: {
      kept: { retriever: new LiveRetriever(['a', 'b']), weight: 0 },
      weighted: { retriever: unavailable(down) },
    },
  });

  // Act
  const result = await retriever.retrieve('rotate key');

  // Assert
  assert.deepEqual(scores(result.passages), [
    ['a', 0],
    ['b', 0],
  ]);
  assert.deepEqual([...result.failures], [['weighted', down]]);
});

void test.each(
  [
    [Number.NaN],
    [Number.POSITIVE_INFINITY],
    [Number.NEGATIVE_INFINITY],
    [-1],
  ] as const,
  ([weight]) =>
    test(`a FusionRetriever refuses a weight of ${weight} when it is made, with a RangeError that names the retriever (#5720)`, () => {
      // Arrange
      const retrievers = {
        kept: { retriever: new LiveRetriever(['a']) },
        weighted: { retriever: new LiveRetriever(['b']), weight },
      };

      // Act and Assert
      assert.throws(() => new FusionRetriever({ retrievers }), {
        name: 'RangeError',
        message: `The weight of weighted is a finite number of 0 or more, not ${weight}`,
      });
    }),
);

test('a FusionRetriever refuses weights of which none is above 0 when it is made (#5720)', () => {
  // Arrange
  const retrievers = {
    kept: { retriever: new LiveRetriever(['a']), weight: 0 },
    weighted: { retriever: new LiveRetriever(['b']), weight: 0 },
  };

  // Act and Assert
  assert.throws(() => new FusionRetriever({ retrievers }), {
    name: 'RangeError',
    message: 'A fusion takes at least one weight above 0: every weight is 0',
  });
});

test('a FusionRetriever takes a weight of 0 beside a weight above 0, and the retriever of weight 0 adds nothing to a score (#5720)', async () => {
  // Arrange
  const retriever = new FusionRetriever({
    retrievers: {
      kept: { retriever: new LiveRetriever(['x']), weight: 0 },
      weighted: { retriever: new LiveRetriever(['y', 'z']) },
    },
  });

  // Act
  const result = await retriever.retrieve('rotate key');

  // Assert
  assert.deepEqual(scores(result.passages), [
    ['y', 1 / 61],
    ['z', 1 / 62],
    ['x', 0],
  ]);
});

// A host retriever that gives the scored passages it is made with, as an
// engine of the host would.
const giving = (
  ...passages: readonly ScoredPassage[]
): Retriever<QueryType, Passage, ScoredPassage> => ({
  unavailable: [],
  retrieve: async () => ({ passages, failures: new Map() }),
});

const passageOf = (id: string, text = `text of ${id}`): Passage => ({
  id,
  text,
  source: id,
  metadata: {},
});

void test.each(
  [
    ['new RankFusion()', new RankFusion()],
    [
      'ScoreFusion(minMax, sum)',
      new ScoreFusion({ normalizer: minMax(), combination: sum() }),
    ],
    [
      'ScoreFusion(distributionBased, sum)',
      new ScoreFusion({ normalizer: distributionBased(), combination: sum() }),
    ],
  ] satisfies readonly (readonly [string, Fusion<ScoreDoc>])[],
  ([name, fusion]) =>
    test(`under ${name}, equal fused scores keep the order in which their ids first appear, a passage is the one of the first retriever that gives it, and its vector the first that a retriever gives`, async () => {
      // Arrange: q and p swap ranks and scores, so each fusion gives them
      // equal sums; q comes first, against the order of the ids. The core's
      // tie order has its own test in fusion.test.ts, both ways. Both
      // retrievers give q a vector; only meaning gives p one.
      const retriever = new FusionRetriever({
        retrievers: {
          keywords: {
            retriever: giving(
              { passage: passageOf('q'), score: 9, vector: [5, 5] },
              {
                passage: passageOf('p', 'p as the keywords list has it'),
                score: 8,
              },
            ),
          },
          meaning: {
            retriever: giving(
              {
                passage: passageOf('p', 'p as the meaning list has it'),
                score: 9,
                vector: [1, 0],
              },
              { passage: passageOf('q'), score: 8, vector: [0, 1] },
            ),
          },
        },
        fusion,
      });

      // Act
      const { passages } = await retriever.retrieve('rotate key');

      // Assert
      assert.deepEqual(
        passages.map(({ passage, vector }) => ({ passage, vector })),
        [
          { passage: passageOf('q'), vector: [5, 5] },
          {
            passage: passageOf('p', 'p as the keywords list has it'),
            vector: [1, 0],
          },
        ],
      );
      assert.equal(passages[0]?.score, passages[1]?.score);
    }),
);

test('a host Fusion<RankedDoc> gets one input for each retriever, named by it, with its weight, 1 when absent, and its passages as docs with their ids, and an empty input for a retriever that was unavailable; the call gives the passages in the order and with the scores of the fusion', async () => {
  // Arrange: the host fusion ranks the ids in the reverse order of their
  // first appearance.
  const down = new SourceRefusedError(503);
  const inputs: FusionInput<RankedDoc>[] = [];
  const reversed: Fusion<RankedDoc> = {
    fuse: (given) => {
      inputs.push(...given);
      return given
        .flatMap(({ docs }) => docs)
        .toReversed()
        .map(({ id }, index) => ({ id, score: 10 - index }));
    },
  };
  const retriever = new FusionRetriever({
    retrievers: {
      labels: {
        retriever: giving(
          { passage: passageOf('a'), score: 0.9 },
          { passage: passageOf('b'), score: 0.4 },
        ),
        weight: 2,
      },
      web: { retriever: new LiveRetriever(['c']) },
      pubmed: { retriever: unavailable(down) },
    },
    fusion: reversed,
  });

  // Act
  const result = await retriever.retrieve('rotate key');

  // Assert
  assert.deepEqual(inputs, [
    {
      name: 'labels',
      weight: 2,
      docs: [
        { id: 'a', passage: passageOf('a'), score: 0.9 },
        { id: 'b', passage: passageOf('b'), score: 0.4 },
      ],
    },
    {
      name: 'web',
      weight: 1,
      docs: [
        { id: 'c', passage: { id: 'c', source: 'c', text: 'c', metadata: {} } },
      ],
    },
    { name: 'pubmed', weight: 1, docs: [] },
  ]);
  assert.deepEqual(result.passages, [
    { passage: { id: 'c', source: 'c', text: 'c', metadata: {} }, score: 10 },
    { passage: passageOf('b'), score: 9 },
    { passage: passageOf('a'), score: 8 },
  ]);
  assert.deepEqual([...result.failures], [['pubmed', down]]);
});

test('a host fusion that gives an id that no retriever gave rejects the call with a TypeError that names the id, as no passage can go with it', async () => {
  // Arrange
  const invented: Fusion<RankedDoc> = {
    fuse: () => [{ id: 'x', score: 1 }],
  };
  const retriever = new FusionRetriever({
    retrievers: { web: { retriever: new LiveRetriever(['a']) } },
    fusion: invented,
  });

  // Act and Assert
  await assert.rejects(retriever.retrieve('rotate key'), {
    name: 'TypeError',
    message:
      'The fusion gave x, which no list holds: a fusion gives only the ids of its inputs',
  });
});

test('under ScoreFusion(none, max), a passage that two retrievers give keeps its greatest weighted score, not the sum, and a weight of 2 on 0.3 ranks above 0.5; the passage is the one of the first retriever that gives it, and its vector the first that a retriever gives (#5585)', async () => {
  // Arrange
  const retriever = new FusionRetriever({
    retrievers: {
      labels: {
        retriever: giving({
          passage: passageOf('x', 'x as the labels have it'),
          score: 0.3,
        }),
        weight: 2,
      },
      pubmed: {
        retriever: giving(
          { passage: passageOf('y'), score: 0.5, vector: [0, 1] },
          {
            passage: passageOf('x', 'x as pubmed has it'),
            score: 0.4,
            vector: [1, 0],
          },
        ),
      },
    },
    fusion: new ScoreFusion({ normalizer: none(), combination: max() }),
  });

  // Act
  const { passages } = await retriever.retrieve('rotate key');

  // Assert: x = max(2 * 0.3, 1 * 0.4) = 0.6; the sum would be 1.
  assert.deepEqual(passages, [
    {
      passage: passageOf('x', 'x as the labels have it'),
      score: 0.6,
      vector: [1, 0],
    },
    { passage: passageOf('y'), score: 0.5, vector: [0, 1] },
  ]);
});

// A host item with fields of its own: the other labels that its store's
// collapse hid, as Elasticsearch's inner_hits sits on the hit, and a note
// that only some items have.
type Collapsed = ScoredPassage & {
  readonly innerHits: { readonly total: number };
  readonly note?: string;
};
void test.each(
  aloneAndPostprocessed<Rescored<Collapsed>>({
    queryVectors: { 'rotate key': [1, 1] },
  }),
  ([name, around]) =>
    test(`${name}, a fused item is the item of the first retriever, in the order of the record's keys, that gives its id, with every field of that item and the fused score in place of its own; no field of a later retriever's item for that id is merged in, but its vector when the first gives none, as Elasticsearch's rrf retriever keeps one document for an id (ADR 0024)`, async () => {
      // Arrange: labels gives x first; more gives x too, with other members,
      // a note and a vector.
      const hosted = (
        ...items: readonly Collapsed[]
      ): Retriever<QueryType, Passage, Collapsed> => ({
        unavailable: [],
        retrieve: async () => ({ passages: items, failures: new Map() }),
      });
      const fusion = around(
        new FusionRetriever({
          retrievers: {
            labels: {
              retriever: hosted(
                {
                  passage: passageOf('x', 'x as the labels have it'),
                  score: 0.3,
                  innerHits: { total: 11 },
                },
                {
                  passage: passageOf('z'),
                  score: 0.2,
                  vector: [1, 1],
                  innerHits: { total: 0 },
                },
              ),
            },
            more: {
              retriever: hosted(
                {
                  passage: passageOf('y'),
                  score: 0.9,
                  vector: [0, 1],
                  innerHits: { total: 1 },
                  note: 'y has a note',
                },
                {
                  passage: passageOf('x', 'x as more has it'),
                  score: 0.8,
                  vector: [1, 0],
                  innerHits: { total: 2 },
                  note: 'x has a note in more',
                },
              ),
            },
          },
        }),
      );

      // Act: the call asks for vectors; labels has none for x.
      const { passages } = await fusion.retrieve('rotate key', {
        includeVectors: true,
      });

      // Assert: reciprocal rank fusion, k 60: x = 1/61 + 1/62, y = 1/61,
      // z = 1/62. deepEqual of the whole items, by id, so a lost field, a
      // merged field or a kept score fails it.
      assert.deepEqual(
        passages.toSorted((a, b) => a.passage.id.localeCompare(b.passage.id)),
        [
          {
            passage: passageOf('x', 'x as the labels have it'),
            score: 1 / 61 + 1 / 62,
            vector: [1, 0],
            innerHits: { total: 11 },
          },
          {
            passage: passageOf('y'),
            score: 1 / 61,
            vector: [0, 1],
            innerHits: { total: 1 },
            note: 'y has a note',
          },
          {
            passage: passageOf('z'),
            score: 1 / 62,
            vector: [1, 1],
            innerHits: { total: 0 },
          },
        ],
      );
    }),
);

// Three products, grouped by metadata.product. The keyword search ranks the
// groups A (a2), B (b1), C (c1); the vector search, cosines to [1, 0, 0, 0],
// ranks B (b2, 1), A (a1, 0.71), C (c2, 0). So the two searches head A and B
// with different passages, rank each of A and B first once, and both rank C
// third with different heads (#5789, paper.md section 4).
const products: readonly Row[] = [
  { id: 'a1', text: 'unrelated words', vector: [1, 1, 0, 0], product: 'A' },
  { id: 'a2', text: 'rotate key key key', vector: [0, 1, 0, 0], product: 'A' },
  {
    id: 'b1',
    text: 'rotate the signing key',
    vector: [0, 0, 1, 0],
    product: 'B',
  },
  { id: 'b2', text: 'nothing here', vector: [1, 0, 0, 0], product: 'B' },
  { id: 'c1', text: 'rotate once', vector: [-1, 0, 0, 0], product: 'C' },
  { id: 'c2', text: 'other words', vector: [0, 0, 0, 1], product: 'C' },
];

test('a fusion of retrievers grouped on one field fuses the groups: topK distinct groups, each headed by the passage of the retriever that ranks the group higher, of the first retriever in the record on a tie, with the fused score of the group (#5789)', async () => {
  // Arrange
  using database = contract(products);
  const store = new SqlitePassageStore({
    database,
    passages: 'docs_passages',
    metadata: (columns) => columns,
  });
  const byProduct = new FieldCollapse({ field: 'metadata.product' });
  const retriever = new FusionRetriever({
    retrievers: {
      keywords: {
        retriever: new SqliteBM25Retriever({
          matching: new OrMatch(
            new SqliteKeywordIndex({ store, table: 'docs_passages_fts' }),
          ),
          grouping: byProduct,
        }),
      },
      meaning: {
        retriever: new SqliteEmbeddingRetriever({
          search: new SqliteExactSearch(
            new SqlitePassageVectors({
              store: store,
              table: 'docs_passage_vectors',
            }),
          ),
          model: model([]),
          grouping: byProduct,
        }),
      },
    },
  });

  // Act
  const results = (await retriever.retrieve('rotate key', { topK: 3 }))
    .passages;

  // Assert: A and B each rank first once and second once; C third in both.
  assert.deepEqual(
    results.map(({ passage, score, collapse }) => [
      passage.id,
      score,
      collapse.values,
    ]),
    [
      ['a2', 1 / 61 + 1 / 62, ['A']],
      ['b2', 1 / 62 + 1 / 61, ['B']],
      ['c1', 2 / 63, ['C']],
    ],
  );
});

test("a fused head carries the vector of its own passage, which another retriever may give, never the vector of another retriever's head of its group (#5789)", async () => {
  // Arrange: d1 heads D in both searches.
  using database = contract([
    ...products,
    { id: 'd1', text: 'rotate key', vector: [2, 1, 0, 0], product: 'D' },
  ]);
  const store = new SqlitePassageStore({
    database,
    passages: 'docs_passages',
    metadata: (columns) => columns,
  });
  const byProduct = new FieldCollapse({ field: 'metadata.product' });
  const retriever = new FusionRetriever({
    retrievers: {
      keywords: {
        retriever: new SqliteBM25Retriever({
          matching: new OrMatch(
            new SqliteKeywordIndex({ store, table: 'docs_passages_fts' }),
          ),
          grouping: byProduct,
        }),
      },
      meaning: {
        retriever: new SqliteEmbeddingRetriever({
          search: new SqliteExactSearch(
            new SqlitePassageVectors({
              store: store,
              table: 'docs_passage_vectors',
            }),
          ),
          model: model([]),
          grouping: byProduct,
        }),
      },
    },
  });

  // Act
  const results = (
    await retriever.retrieve('rotate key', { topK: 4, includeVectors: true })
  ).passages;

  // Assert: the keyword search gives no vectors and heads A, C and D (d1
  // ranks first or second, as high as the vector search ranks D); the vector
  // search heads A with a1 and C with c2, so a2 and c1 have none, and d1 has
  // the vector that the vector search gives for it.
  assert.deepEqual(
    results
      .map(({ passage, vector }) => [passage.id, vector])
      .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
    [
      ['a2', undefined],
      ['b2', [1, 0, 0, 0]],
      ['c1', undefined],
      ['d1', [2, 1, 0, 0]],
    ],
  );
});

test('UngroupRetriever gives the heads of a grouped retriever as plain items, without their groups and with the vectors the call asks for, so they fuse beside a plain retriever on the passage id, where a group can come back more than once (#5789)', async () => {
  // Arrange
  using database = contract(products);
  const store = new SqlitePassageStore({
    database,
    passages: 'docs_passages',
    metadata: (columns) => columns,
  });
  const retriever = new FusionRetriever({
    retrievers: {
      keywords: {
        retriever: new SqliteBM25Retriever({
          matching: new OrMatch(
            new SqliteKeywordIndex({ store, table: 'docs_passages_fts' }),
          ),
        }),
      },
      meaning: {
        retriever: new UngroupRetriever({
          retriever: new SqliteEmbeddingRetriever({
            search: new SqliteExactSearch(
              new SqlitePassageVectors({
                store: store,
                table: 'docs_passage_vectors',
              }),
            ),
            model: model([]),
            grouping: new FieldCollapse({ field: 'metadata.product' }),
          }),
        }),
      },
    },
  });

  // Act
  const results = (
    await retriever.retrieve('rotate key', { topK: 6, includeVectors: true })
  ).passages;

  // Assert: keywords [a2, b1, c1], without vectors; meaning heads [b2, a1,
  // c2], with theirs.
  assert.deepEqual(
    results.map((item) => [
      item.passage.id,
      item.score,
      item.vector,
      Object.keys(item).toSorted(),
    ]),
    [
      ['a2', 1 / 61, undefined, ['passage', 'score']],
      ['b2', 1 / 61, [1, 0, 0, 0], ['passage', 'score', 'vector']],
      ['b1', 1 / 62, undefined, ['passage', 'score']],
      ['a1', 1 / 62, [1, 1, 0, 0], ['passage', 'score', 'vector']],
      ['c1', 1 / 63, undefined, ['passage', 'score']],
      ['c2', 1 / 63, [0, 0, 0, 1], ['passage', 'score', 'vector']],
    ],
  );
});

test('UngroupRetriever passes the failures of its retriever up unchanged (#5789)', async () => {
  // Arrange
  using database = contract(products);
  const meaning = new SqliteEmbeddingRetriever({
    search: new SqliteExactSearch(
      new SqlitePassageVectors({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: model([]),
    grouping: new FieldCollapse({ field: 'metadata.product' }),
  });
  type Head = Awaited<ReturnType<typeof meaning.retrieve>>['passages'][number];
  const down = new SourceRefusedError(503);
  const web: Retriever<string, Head['passage'], Head> = {
    unavailable: [SourceRefusedError],
    retrieve: () => Promise.reject(down),
  };
  const retriever = new UngroupRetriever({
    retriever: new FusionRetriever({
      retrievers: { meaning: { retriever: meaning }, web: { retriever: web } },
    }),
  });

  // Act
  const result = await retriever.retrieve('rotate key', { topK: 3 });

  // Assert
  assert.deepEqual(
    result.passages.map(({ passage }) => passage.id),
    ['b2', 'a1', 'c2'],
  );
  assert.deepEqual(result.failures, new Map([['web', down]]));
});
