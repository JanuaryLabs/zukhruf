# Recipe: Score runs on a test collection

**Use case.** You compare two retrieval systems on one test collection: nDCG@3, RR and P@2 for each query, and their mean for each run. Each run must be scored on the same queries, so that the two runs compare paired, and a query's own document must not count when the queries are documents of the corpus. You keep each run's per-query values in trec_eval's `-q` text, so that a later step reads them without a new run of the system.

**What you need.** A `TestCollection` with its `ignoreIdenticalIds`, the runs (`TrecRun` reads their files), the measures of `./ranking`, `RelevanceEvaluator` and `TrecRes`.

## The steps

1. Build the evaluator once, with the collection and a list of measures: `new RelevanceEvaluator(collection, measures)`. Each measure names itself, as ir_measures prints it (`nDCG@3`, `RR`, `P@2`), and that name names its lines in the scores text; a list that names one measure twice is a `RangeError`.
2. Call `evaluator.evaluate(run)` for each run. It gives `{ run, scores, meanScores }`: `scores` is measure → query → value, and `meanScores` is measure → mean.
3. Write each evaluation with `new TrecRes().stringify(evaluation)`, and read the text back with `new TrecRes().parse(text)`.

## The program

It scores two runs on a collection of three queries whose ids are also documents, prints the mean of each measure for each run, writes each run's scores text to a temporary folder, and prints one file and the RR that `parse` reads back from it.

```ts title="score-runs-on-a-test-collection.ts"
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MemoryCorpus,
  NormalizedDcg,
  RankedPrecision,
  ReciprocalRank,
  RelevanceEvaluator,
  TestCollection,
  TrecQrels,
  TrecRes,
  TrecRun,
} from '@zukhruf/evals/ranking';

// Each query is also a document of the corpus, under the same id.
const collection = new TestCollection({
  corpus: new MemoryCorpus(
    new Map(
      ['q1', 'q2', 'q3', 'a', 'b', 'c', 'd'].map((id) => [
        id,
        { title: undefined, text: `the text of ${id}` },
      ]),
    ),
  ),
  queries: new Map([
    ['q1', 'the text of q1'],
    ['q2', 'the text of q2'],
    ['q3', 'the text of q3'],
  ]),
  qrels: new TrecQrels().parse(
    'q1 0 a 2\nq1 0 b 0\nq2 0 c 1\nq2 0 q1 1\nq3 0 d 1\n',
  ),
  ignoreIdenticalIds: true,
});

const runs = [
  new TrecRun().parse(
    [
      'q1 Q0 q1 1 9.1 bm25',
      'q1 Q0 b 2 7.4 bm25',
      'q1 Q0 a 3 6.0 bm25',
      'q2 Q0 q2 1 8.8 bm25',
      'q2 Q0 c 2 5.2 bm25',
      'q2 Q0 q1 3 4.9 bm25',
    ].join('\n'),
    { name: 'bm25' },
  ),
  new TrecRun().parse(
    [
      'q1 Q0 a 1 0.91 dense',
      'q1 Q0 c 2 0.80 dense',
      'q2 Q0 q1 1 0.77 dense',
      'q2 Q0 b 2 0.70 dense',
      'q3 Q0 d 1 0.95 dense',
    ].join('\n'),
    { name: 'dense' },
  ),
];

// Each measure names itself, as ir_measures prints it: nDCG@3, RR and P@2.
const evaluator = new RelevanceEvaluator(collection, [
  new NormalizedDcg({ k: 3 }),
  new ReciprocalRank(),
  new RankedPrecision({ k: 2 }),
]);

const folder = await mkdtemp(join(tmpdir(), 'scores-'));
const means: Record<string, Record<string, number>> = {};
for (const run of runs) {
  const evaluation = evaluator.evaluate(run);
  means[evaluation.run] = Object.fromEntries(
    [...evaluation.meanScores].map(([measure, mean]) => [
      measure,
      Number(mean.toFixed(4)),
    ]),
  );
  await writeFile(
    join(folder, `${evaluation.run}.txt`),
    new TrecRes().stringify(evaluation),
  );
}
console.table(means);
const text = await readFile(join(folder, 'bm25.txt'), 'utf8');
console.log(text);
console.log(new TrecRes().parse(text).scores.get('RR'));
```

Output:

```text
┌─────────┬────────┬─────┬─────┐
│ (index) │ nDCG@3 │ RR  │ P@2 │
├─────────┼────────┼─────┼─────┤
│ bm25    │ 0.5436 │ 0.5 │ 0.5 │
│ dense   │ 0.871  │ 1   │ 0.5 │
└─────────┴────────┴─────┴─────┘
runid	all	bm25
nDCG@3	q1	0.6309297535714575
nDCG@3	q2	1
nDCG@3	q3	0
nDCG@3	all	0.5436432511904858
RR	q1	0.5
RR	q2	1
RR	q3	0
RR	all	0.5
P@2	q1	0.5
P@2	q2	1
P@2	q3	0
P@2	all	0.5

Map(3) { 'q1' => 0.5, 'q2' => 1, 'q3' => 0 }
```

## What the output shows

- **`bm25` ranks each query's own document first, and it does not count.** The collection sets `ignoreIdenticalIds`, so `q1` leaves the list of `q1` before any measure, and `b` and `a` move up to ranks 1 and 2: RR 0.5. For `q2`, `c` and `q1` move up, and both are relevant: RR 1 and P@2 1. BEIR's `EvaluateRetrieval.evaluate(ignore_identical_ids=True)` drops the same documents.
- **`bm25` has no list for `q3`, and `q3` scores 0.** Each judged query is scored, as trec_eval's `-c` scores it, so both runs are scored on the same three queries ([ranking ADR 0016](../adr/ranking/0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md)).
- **The `all` line of each measure is the mean of its query lines.** `TrecRes` writes trec_eval's arithmetic, a plain sum over the count; `meanScores` is the mean of the package (`Totals`, CPython's `sum`). The two can differ in the last bit, so compare a run's means from one of them only.

## Things to know

- **One evaluator holds the collection and the measures, and `evaluate` takes one run**, as pytrec_eval's `RelevanceEvaluator(qrels, measures).evaluate(run)` does. Runs of one evaluator always compare on the same queries and measures.
- **The evaluator reads the ids of the queries only**, so it scores a `TestCollection<Q>` of any query: a string, or the record that a layout's `QueryFormat` reads ([ranking ADR 0019](../adr/ranking/0019-a-query-is-a-string-or-a-hosts-record-and-a-query-format-reads-and-writes-its-row.md)).
- **A run whose every document is its query's own scores 0 on each judged query.** No document is left, as pytrec_eval scores a query with no result.
- **`TrecRes` writes each value as its full double, where trec_eval prints 4 decimals**, so a comparison of two runs reads the exact values. `stringify` refuses what `parse` cannot read back: an id with white space, a measure named `runid`, a query named `all`, a measure with no query and a value that is not finite.
- **The file IO stays with the program.** `TrecRes` parses and stringifies text, as the other formats of `./ranking` do ([ranking ADR 0013](../adr/ranking/0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)).
