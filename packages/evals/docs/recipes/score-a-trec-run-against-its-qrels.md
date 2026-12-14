# Recipe: Score a TREC run against its qrels

**Use case.** A retrieval eval keeps its judgments and its system's results on disk, in the files that trec_eval, pytrec_eval, ir_measures and ranx read: the qrels (`query 0 document grade`) and a run (`query Q0 document rank score name`). The eval writes them once, and anyone can score them again, with `./ranking` or with trec_eval, and get the same numbers. An eval that invents its own file, such as a `labels.json` of its own shape, can be read only by its own code.

**What you need.** `Qrels` and `Run` of `@zukhruf/evals/ranking` to write and read the files, `RunSamples` to score a run against its qrels, and `RunLog` of the core for the mean of each measure.

## The steps

1. Build the `Qrels` (or read the qrels JSON that a judge wrote, `new JsonQrels().parse(text)`) and the `Run` of the system, with the score of each document.
2. Write them with `new TrecQrels().stringify(qrels)` and `new TrecRun().stringify(run)`. The run is written in trec_eval's order, with the rank from 1.
3. Read them back with `new TrecQrels().parse(text)` and `new TrecRun().parse(text, { name })`, as trec_eval reads them; the run file holds no line when the system found nothing, so the reader names the run.
4. Score the run with `new RunSamples(run, { qrels, scorer, queries })` and give the samples to `RunLog`. Name the query set: `'intersection'` is trec_eval's default, `'complete'` is its `-c`.

## The program

It writes the qrels of three queries and a run that returned nothing for `q3`, reads them back, and prints the run file and the mean of four measures in each query set.

```ts title="score-a-trec-run.ts"
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  Precision,
  RunLog,
  SampleAveraged,
  type Scorer,
  ScorerSet,
} from '@zukhruf/evals';
import {
  AveragePrecision,
  NormalizedDcg,
  Qrels,
  RankedMatches,
  type Ranking,
  RankingComparer,
  ReciprocalRank,
  Run,
  RunSamples,
  TrecQrels,
  TrecRun,
} from '@zukhruf/evals/ranking';

// The judge's grades: 0 judged nonrelevant, 1 relevant, 2 highly relevant.
const qrels = new Qrels(
  new Map([
    [
      'q1',
      new Map([
        ['d1', 2],
        ['d2', 0],
        ['d3', 1],
      ]),
    ],
    [
      'q2',
      new Map([
        ['d4', 1],
        ['d5', 2],
      ]),
    ],
    ['q3', new Map([['d6', 1]])],
  ]),
);
// One system's scored documents. It returned nothing for q3, and a
// document of q2 ties with another on its score.
const run = new Run(
  new Map([
    [
      'q1',
      [
        { id: 'd3', score: 12.5 },
        { id: 'd9', score: 11 },
        { id: 'd1', score: 9.25 },
      ],
    ],
    [
      'q2',
      [
        { id: 'd4', score: 7 },
        { id: 'd5', score: 7 },
        { id: 'd8', score: 3 },
      ],
    ],
  ]),
  { name: 'bm25' },
);

const folder = await mkdtemp(join(tmpdir(), 'trec-'));
await writeFile(join(folder, 'qrels.txt'), new TrecQrels().stringify(qrels));
await writeFile(join(folder, 'bm25.run'), new TrecRun().stringify(run));
console.log(await readFile(join(folder, 'bm25.run'), 'utf8'));

const judged = new TrecQrels().parse(
  await readFile(join(folder, 'qrels.txt'), 'utf8'),
);
const ranked = new TrecRun().parse(
  await readFile(join(folder, 'bm25.run'), 'utf8'),
  { name: 'bm25' },
);

const mean = (scorer: Scorer<Ranking>) =>
  new SampleAveraged(scorer, { whenEmpty: 0 });
const scorer = new ScorerSet(
  {
    'nDCG@10': mean(new NormalizedDcg({ k: 10 })),
    'P@2': mean(new Precision(new RankedMatches({ k: 2 }))),
    MAP: mean(new AveragePrecision()),
    MRR: mean(new ReciprocalRank()),
  },
  { comparer: new RankingComparer() },
);

for (const queries of ['intersection', 'complete'] as const) {
  const log = new RunLog(
    {
      id: `${ranked.name}-${queries}`,
      label: ranked.name,
      createdAt: new Date(),
    },
    new RunSamples(ranked, { qrels: judged, scorer, queries }),
  );
  const experiment = log.experiment();
  const means = ['nDCG@10', 'P@2', 'MAP', 'MRR'].map(
    (name) => `${name} ${experiment.total(name).value.toFixed(4)}`,
  );
  console.log(
    `${queries.padEnd(12)} ${log.samples.length} queries  ${means.join('  ')}`,
  );
}
```

Output:

```
q1 Q0 d3 1 12.5 bm25
q1 Q0 d9 2 11 bm25
q1 Q0 d1 3 9.25 bm25
q2 Q0 d5 1 7 bm25
q2 Q0 d4 2 7 bm25
q2 Q0 d8 3 3 bm25

intersection 2 queries  nDCG@10 0.8801  P@2 0.7500  MAP 0.9167  MRR 1.0000
complete     3 queries  nDCG@10 0.5867  P@2 0.5000  MAP 0.6111  MRR 0.6667
```

trec_eval at 5a3423cf gives the same means for the two files the program wrote: `ndcg_cut_10` 0.8801, `P_2` 0.7500, `map` 0.9167 and `recip_rank` 1.0000 over 2 queries without `-c`, and 0.5867, 0.5000, 0.6111 and 0.6667 over 3 queries with `-c`.

## What the output shows

- `d4` and `d5` of `q2` tie on the score 7, and the run file puts `d5` first: trec_eval breaks a tie by the greater id ([ranking ADR 0007](../adr/ranking/0007-trec-files-are-read-as-trec-eval-reads-them.md), rule 9). The rank column is the place in that order, and a reader ignores it.
- The run holds no line for `q3`. `'intersection'` scores the 2 queries that both files hold. `'complete'` scores the 3 queries of the qrels, and `q3` gives each measure 0. One run and one qrels give MAP 0.9167 or 0.6111, with no error either way.

## Things to know

- **Name the query set.** `queries` has no default, because trec_eval's default and its `-c` both look right and give other numbers ([ranking ADR 0011](../adr/ranking/0011-the-samples-of-a-run-take-a-scorer-and-name-trec-evals-query-set.md)). A query of the run that the qrels lack counts in neither set.
- **A run holds scores, not only an order.** trec_eval reads the score of each line and orders by it. A system that gives only an order gives each document a score that falls with its place, such as `-place`, before it builds the `Run`.
- **A run file holds no latency.** A sample of `RunSamples` has no call part. A host that measured a latency for each query adds `{ call: { replayed: false, latencyMs } }` to each sample before it renders `Latency`.
- **Qrels on disk are ranx's qrels JSON.** An eval keeps the qrels that its judge wrote as `qrels.json` (`new JsonQrels().stringify(qrels)` and `parse`) and writes TREC qrels when trec_eval needs them ([ranking ADR 0010](../adr/ranking/0010-qrels-on-disk-are-ranxs-qrels-json.md)).
