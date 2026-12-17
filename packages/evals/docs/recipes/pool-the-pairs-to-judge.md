# Recipe: Pool the pairs to judge

**Use case.** The qrels of a test collection grade only the documents that the systems of their time found, so a new system's top documents hold pairs that no one graded, and every measure reads them as not relevant. A new collection has no grades at all, and after a first judging only some of its queries have any. Before a judge grades anything, you need the list of pairs to grade: TREC's depth-k pool, the union of each run's first k documents for each query, with the pairs that the human grades already grade marked.

**What you need.** The `Topics` of the collection, its corpus and its queries with its `ignoreIdenticalIds`, its `TopicsWithQrels` when some of its queries have human grades, or its `TestCollection` when each has; the runs to pool (`TrecRun` reads their files); and `DepthPool`. `Qrels` and `JsonQrels` keep the pool as a file.

## The steps

1. Build `new Topics({ corpus, queries, ignoreIdenticalIds })` for a collection with no human grades yet: `layout.readTopics(fileSystem)` reads the corpus and every query of a folder that has no qrels file. A collection with human grades for some of its queries is `new TopicsWithQrels({ ...topics, qrels })`, and one with grades for each query is a `TestCollection`, which is `TopicsWithQrels` too.
2. Pool the runs with `new DepthPool({ depth }).pool(topics, runs)`. Of `TopicsWithQrels` or a `TestCollection`, a pair that the qrels grade keeps its grade, and every other pooled pair gets -1, those of a query that the qrels do not judge too. Of plain `Topics`, every pooled pair gets -1.
3. Read the counts `pool.pairs`, `pool.judged` and `pool.toGrade`.
4. Give `pool.select('to-grade')` to the judge. `pool.select('graded')` gives the graded pairs, to check a judge against them.
5. To keep the pool as a file, write `new JsonQrels().stringify(new Qrels(pool.qrels))`.

## The program

It pools the first 2 documents of two runs on topics whose query ids are also documents, with the human grades of the collection, and prints the counts, the pairs to grade and the pool's qrels. It then pools the same runs with no human grades, and with the grades of `q1` alone, as after a first judging.

```ts title="pool-the-pairs-to-judge.ts"
import {
  DepthPool,
  JsonQrels,
  MemoryCorpus,
  Qrels,
  TestCollection,
  Topics,
  TopicsWithQrels,
  TrecQrels,
  TrecRun,
} from '@zukhruf/evals/ranking';

// Each query is also a document of the corpus, under the same id.
const topics = new Topics({
  corpus: new MemoryCorpus(
    new Map(
      ['q1', 'q2', 'a', 'b', 'c', 'd', 'e'].map((id) => [
        id,
        { title: undefined, text: `the text of ${id}` },
      ]),
    ),
  ),
  queries: new Map([
    ['q1', 'the text of q1'],
    ['q2', 'the text of q2'],
  ]),
  ignoreIdenticalIds: true,
});
// The same topics with the human grades of the collection.
const collection = new TestCollection({
  ...topics,
  qrels: new TrecQrels().parse('q1 0 a 2\nq1 0 b 0\nq2 0 c 1\n'),
});

const runs = [
  new TrecRun().parse(
    [
      'q1 Q0 q1 1 9.1 bm25',
      'q1 Q0 a 2 7.4 bm25',
      'q1 Q0 d 3 6.0 bm25',
      'q1 Q0 e 4 5.5 bm25',
      'q2 Q0 c 1 8.8 bm25',
      'q2 Q0 e 2 5.2 bm25',
    ].join('\n'),
    { name: 'bm25' },
  ),
  new TrecRun().parse(
    [
      'q1 Q0 b 1 0.91 dense',
      'q1 Q0 a 2 0.80 dense',
      'q1 Q0 c 3 0.75 dense',
      'q2 Q0 d 1 0.77 dense',
      'q2 Q0 c 2 0.70 dense',
    ].join('\n'),
    { name: 'dense' },
  ),
];

const pool = new DepthPool({ depth: 2 }).pool(collection, runs);

console.log(
  `${pool.pairs} pairs: ${pool.judged} judged, ${pool.toGrade} to grade`,
);
console.log(pool.select('to-grade'));
process.stdout.write(new JsonQrels().stringify(new Qrels(pool.qrels)));

const first = new DepthPool({ depth: 2 }).pool(topics, runs);
console.log(
  `\nWith no human grades: ${first.pairs} pairs, ${first.toGrade} to grade`,
);

// After a first judging that graded q1 alone, the pool keeps those grades.
const again = new DepthPool({ depth: 2 }).pool(
  new TopicsWithQrels({
    ...topics,
    qrels: new TrecQrels().parse('q1 0 a 2\nq1 0 b 0\n'),
  }),
  runs,
);
console.log(
  `With the grades of q1 alone: ${again.pairs} pairs, ${again.toGrade} to grade`,
);
console.log(again.select('to-grade'));
```

Output:

```text
6 pairs: 3 judged, 3 to grade
[
  { query: 'q1', document: 'd' },
  { query: 'q2', document: 'e' },
  { query: 'q2', document: 'd' }
]
{
  "q1": {
    "a": 2,
    "d": -1,
    "b": 0
  },
  "q2": {
    "c": 1,
    "e": -1,
    "d": -1
  }
}

With no human grades: 6 pairs, 6 to grade
With the grades of q1 alone: 6 pairs, 4 to grade
[
  { query: 'q1', document: 'd' },
  { query: 'q2', document: 'c' },
  { query: 'q2', document: 'e' },
  { query: 'q2', document: 'd' }
]
```

## What the output shows

- **`bm25` ranks `q1` first for the query `q1`, and `q1` is not pooled.** The topics set `ignoreIdenticalIds`, so the pool drops the query's own document before the cut, as `RelevanceEvaluator` drops it before any measure. `a` and `d` move up into the first 2, and no grade is paid for a query against itself.
- **`a`, `b` and `c` keep the human grades**, 2, 0 and 1. `d` and `e` are pooled and graded by no one: -1. With no human grades, the same 6 pairs are pooled, and each is to grade. With the grades of `q1` alone, `a` and `b` keep theirs, and each pair of `q2`, `c` too, is to grade: the qrels judge no `q2` yet. `c` at rank 3 of `dense` for `q1` and `e` at rank 4 of `bm25` are below the depth, so they are not in the pool.
- **The pool holds trec_eval's three states.** A grade of 0 or more is judged, a grade below 0 is in the pool but not judged, and a pair that the pool does not hold is not in the pool ([ranking ADR 0004](../adr/ranking/0004-ranking-scores-incomplete-qrels-as-trec-eval-10-does.md)). Score the qrels only after the judge's grades replace the -1 grades: every measure reads a -1 as not relevant.

## Things to know

- **The pool is trectools' `TrecPoolMaker.make_pool(runs, strategy="topX")`**, with each run's documents in trec_eval's order ([ranking ADR 0016](../adr/ranking/0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md)). trectools pools from the runs alone, so the pool needs no qrels ([ranking ADR 0018](../adr/ranking/0018-topics-are-the-corpus-and-the-queries-with-no-grades-yet-and-a-depth-pool-pools-from-them-as-trectools-does.md)).
- **The type of the topics picks the grades.** `pool(topics, runs)` keeps the human grades of `TopicsWithQrels` and of a `TestCollection`, which their constructors already checked against the corpus and the queries. To pool again after a judging, as TREC keeps the judgments of earlier rounds, give `TopicsWithQrels` of every query and the grades so far: a pair already graded is no pair to grade again. To pool a judged collection with no human grades, give plain `Topics` of its corpus and queries.
- **The pool reads the ids of the queries only**, so it takes `Topics<Q>` of any query: a string, or the record that a layout's `QueryFormat` reads ([ranking ADR 0019](../adr/ranking/0019-a-query-is-a-string-or-a-hosts-record-and-a-query-format-reads-and-writes-its-row.md)). The judge that grades the pairs reads the query.
- **A pool of depth k keeps every measure at a cutoff of k or less exact** once its pairs are graded. Pool at the deepest cutoff that you score.
- **A query that no run answers has no entry**, and a pool with no pair is a pool too, which `Qrels` refuses. Check `pool.pairs` before `new Qrels(pool.qrels)`.
- **`select(pairs)` refuses a pair that is not in the pool** with a `TypeError`. Runs that share a name, and a depth that is not a whole number of 1 or more, are refused too.
