# Recipe: Score runs on the qrels of a test collection

**Use case.** You compare two retrieval systems on one test collection: nDCG@3, RR and P@2 for each query, and their mean for each run. Each run must be scored on the same queries, so that the two runs compare paired. You keep each run's per-query values in trec_eval's `-q` text, so that a later step reads them without a new run of the system.

**What you need.** The `Qrels` of the collection (`TrecQrels`, `BeirQrels`, `JsonQrels` or `JsonLinesQrels` reads their file), the runs (`TrecRun` reads their files), the measures of `./ranking`, `RelevanceEvaluator` and `TrecRes`.

## The steps

1. Build the evaluator once, with the qrels and a list of measures: `new RelevanceEvaluator(qrels, measures)`. Each measure names itself, as ir_measures prints it (`nDCG@3`, `RR`, `P@2`), and that name names its lines in the scores text; a list that names one measure twice is a `RangeError`.
2. Call `evaluator.evaluate(run)` for each run. It gives `{ run, scores, meanScores }`: `scores` is measure → query → value, and `meanScores` is measure → mean.
3. Write each evaluation with `new TrecRes().stringify(evaluation)`, and read the text back with `new TrecRes().parse(text)`.

## The program

It scores two runs on the qrels of three queries, prints the mean of each measure for each run, writes each run's scores text to a temporary folder, and prints one file and the RR that `parse` reads back from it.

```ts title="score-runs-on-a-test-collection.ts"
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  NormalizedDcg,
  RankedPrecision,
  ReciprocalRank,
  RelevanceEvaluator,
  TrecQrels,
  TrecRes,
  TrecRun,
} from '@zukhruf/evals/ranking';

const qrels = new TrecQrels().parse(
  'q1 0 a 2\nq1 0 b 0\nq2 0 c 1\nq2 0 e 1\nq3 0 d 1\n',
);

const runs = [
  new TrecRun().parse(
    [
      'q1 Q0 b 1 7.4 bm25',
      'q1 Q0 a 2 6.0 bm25',
      'q2 Q0 c 1 5.2 bm25',
      'q2 Q0 e 2 4.9 bm25',
    ].join('\n'),
    { name: 'bm25' },
  ),
  new TrecRun().parse(
    [
      'q1 Q0 a 1 0.91 dense',
      'q1 Q0 c 2 0.80 dense',
      'q2 Q0 e 1 0.77 dense',
      'q2 Q0 b 2 0.70 dense',
      'q3 Q0 d 1 0.95 dense',
    ].join('\n'),
    { name: 'dense' },
  ),
];

// Each measure names itself, as ir_measures prints it: nDCG@3, RR and P@2.
const evaluator = new RelevanceEvaluator(qrels, [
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

- **A measure reads the grades of the ranked documents.** `bm25` puts `b`, a document of grade 0, before `a` for `q1`: RR 0.5. For `q2`, both of its documents are relevant: RR 1 and P@2 1.
- **`bm25` has no list for `q3`, and `q3` scores 0.** Each judged query is scored, as trec_eval's `-c` scores it, so both runs are scored on the same three queries ([ranking ADR 0016](../adr/ranking/0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md)).
- **The `all` line of each measure is the mean of its query lines.** `TrecRes` writes trec_eval's arithmetic, a plain sum over the count; `meanScores` is the mean of the package (`Totals`, CPython's `sum`). The two can differ in the last bit, so compare a run's means from one of them only.

## Things to know

- **One evaluator holds the qrels and the measures, and `evaluate` takes one run**, as pytrec_eval's `RelevanceEvaluator(qrels, measures).evaluate(run)` does. Runs of one evaluator always compare on the same queries and measures.
- **The evaluator keeps every document of a run, a query's own document too.** When the queries are documents of the corpus, give the `TestCollection` to `RetrievalEvaluator` of [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme). It drops each query's own document first when the collection sets `ignoreIdenticalIds`, as BEIR does, and then scores as this program does. This recipe scored a `TestCollection` until #11270 ([ranking ADR 0030](../adr/ranking/0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)).
- **`TrecRes` writes each value as its full double, where trec_eval prints 4 decimals**, so a comparison of two runs reads the exact values. `stringify` refuses what `parse` cannot read back: an id with white space, a measure named `runid`, a query named `all`, a measure with no query and a value that is not finite.
- **The file IO stays with the program.** `TrecRes` parses and stringifies text, as the other formats of `./ranking` do ([ranking ADR 0013](../adr/ranking/0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)).
