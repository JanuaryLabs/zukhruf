# Recipe: Pool the pairs to judge

**Use case.** The qrels of a test collection grade only the documents that the systems of their time found, so a new system's top documents hold pairs that no one graded, and every measure reads them as not relevant. Before a judge grades anything, you need the list of pairs to grade: TREC's depth-k pool, the union of each run's first k documents for each query, with the pairs that the qrels already grade marked.

**What you need.** A `TestCollection` with its `ignoreIdenticalIds`, the runs to pool (`TrecRun` reads their files), and `DepthPool`. `Qrels` and `JsonQrels` keep the pool as a file.

## The steps

1. Pool the runs with `new DepthPool({ depth }).pool(collection, runs)`. A pair that the collection's qrels grade keeps its grade, and a pooled pair that they do not grade gets -1.
2. Read the counts `pool.pairs`, `pool.judged` and `pool.toGrade`.
3. Give `pool.select('to-grade')` to the judge. `pool.select('graded')` gives the graded pairs, to check a judge against them.
4. To keep the pool as a file, write `new JsonQrels().stringify(new Qrels(pool.qrels))`.

## The program

It pools the first 2 documents of two runs on a collection whose query ids are also documents, and prints the counts, the pairs to grade and the pool's qrels.

```ts title="pool-the-pairs-to-judge.ts"
import {
  DepthPool,
  JsonQrels,
  Qrels,
  TestCollection,
  TrecQrels,
  TrecRun,
} from '@zukhruf/evals/ranking';

// Each query is also a document of the corpus, under the same id.
const collection = new TestCollection({
  corpus: new Map(
    ['q1', 'q2', 'a', 'b', 'c', 'd', 'e'].map((id) => [
      id,
      { title: undefined, text: `the text of ${id}` },
    ]),
  ),
  queries: new Map([
    ['q1', 'the text of q1'],
    ['q2', 'the text of q2'],
  ]),
  qrels: new TrecQrels().parse('q1 0 a 2\nq1 0 b 0\nq2 0 c 1\n'),
  ignoreIdenticalIds: true,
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
  ),
  new TrecRun().parse(
    [
      'q1 Q0 b 1 0.91 dense',
      'q1 Q0 a 2 0.80 dense',
      'q1 Q0 c 3 0.75 dense',
      'q2 Q0 d 1 0.77 dense',
      'q2 Q0 c 2 0.70 dense',
    ].join('\n'),
  ),
];

const pool = new DepthPool({ depth: 2 }).pool(collection, runs);

console.log(
  `${pool.pairs} pairs: ${pool.judged} judged, ${pool.toGrade} to grade`,
);
console.log(pool.select('to-grade'));
process.stdout.write(new JsonQrels().stringify(new Qrels(pool.qrels)));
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
```

## What the output shows

- **`bm25` ranks `q1` first for the query `q1`, and `q1` is not pooled.** The collection sets `ignoreIdenticalIds`, so the pool drops the query's own document before the cut, as `RelevanceEvaluator` drops it before any measure. `a` and `d` move up into the first 2, and no grade is paid for a query against itself.
- **`a`, `b` and `c` keep the grades of the qrels**, 2, 0 and 1. `d` and `e` are pooled and graded by no one: -1. `c` at rank 3 of `dense` for `q1` and `e` at rank 4 of `bm25` are below the depth, so they are not in the pool.
- **The pool holds trec_eval's three states.** A grade of 0 or more is judged, a grade below 0 is in the pool but not judged, and a pair that the pool does not hold is not in the pool ([ranking ADR 0004](../adr/ranking/0004-ranking-scores-incomplete-qrels-as-trec-eval-10-does.md)). Score the qrels only after the judge's grades replace the -1 grades: every measure reads a -1 as not relevant.

## Things to know

- **The pool is trectools' `TrecPoolMaker.make_pool(runs, strategy="topX")`**, with each run's documents in trec_eval's order ([ranking ADR 0016](../adr/ranking/0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md)).
- **A pool of depth k keeps every measure at a cutoff of k or less exact** once its pairs are graded. Pool at the deepest cutoff that you score.
- **A query that no run answers has no entry**, and a pool with no pair is a pool too, which `Qrels` refuses. Check `pool.pairs` before `new Qrels(pool.qrels)`.
- **`select(pairs)` refuses a pair that is not in the pool** with a `TypeError`. Runs that share a name, and a depth that is not a whole number of 1 or more, are refused too.
