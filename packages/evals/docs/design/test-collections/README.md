# Test collections in `@zukhruf/evals/ranking` — design for review

> **Design for review (zukhruf #7501).** No code exists yet. This page is the API on paper, and each code block on it is proposed. Each decision is a design ADR in `adr/` beside it. Ezz revived #7501 on 2026-12-10 ("Revive all of #7501"), after he dropped it on 2026-12-07. After Ezz rules on the paper, the README section below moves into `packages/evals/README.md`, the terms into `CONTEXT.md`, design ADRs 0004 to 0009 into `docs/adr/ranking/` as ranking ADRs 0006 to 0011 (ranking ADRs 0001 to 0005 exist), and this folder goes.

## Why

`./ranking` scores ranked lists as trec_eval and pytrec_eval do, but it reads none of the files that trec_eval, pytrec_eval, ir_measures, ranx and BEIR read. Each eval that has a test collection on disk writes its own readers and writers (the device survey of 2026-12-07, `~/Desktop/January/research/reports/evals-on-this-device-test-collections.md`, and the research report of 2026-12-10, `~/.claude/scratch/research/evals-test-collections-refresh.md`):

| Place                                                                                                | Reads                                                                      | Writes                                                                          |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| retrieval-eval `packages/collection`, `packages/run`, `packages/score`                               | BEIR corpus, queries, qrels TSV; `qrels.json`; TREC runs (any white space) | `qrels.json`; TREC runs in trec_eval's order; trec_eval `-q` scores             |
| agent-plugin `skills/memory-curator/eval` (`data.ts`, `run.ts`, `freeze.ts`, `judge.ts`, `score.ts`) | BEIR corpus, queries, qrels TSV; TREC runs (split on one space)            | BEIR corpus, queries, qrels TSV; TREC runs                                      |
| mteb `recipes/beir-keyword/beir.ts:89-127`                                                           | BEIR corpus, queries, qrels TSV                                            | —                                                                               |
| `@zukhruf/mteb` loader (`retrieval-dataset-loaders.ts`)                                              | MTEB's JSON Lines variant of BEIR                                          | —                                                                               |
| agent-backlog `apps/eval` (#7501, data point of 2026-12-07)                                          | —                                                                          | needs TREC qrels and runs for pytrec_eval, ir_measures and ranx; writes no copy |

The copies, counted by knowledge (research report, K1 to K14):

| Knowledge                               | Copies | Strike                                                              |
| --------------------------------------- | ------ | ------------------------------------------------------------------- |
| BEIR corpus, queries and qrels TSV read | 3      | 3: extract                                                          |
| TREC run read                           | 2      | 2; agent-backlog is the third consumer                              |
| TREC run write                          | 2      | 2; agent-backlog is the third consumer                              |
| trec_eval's tie order                   | 2      | 2 (retrieval-eval `RunFile`, evals' private `RankingComparer.#ids`) |
| ranx's qrels JSON read and write        | 1      | Ezz's ruling of 2026-12-07 makes it the on-disk qrels               |
| BEIR write                              | 1      | the same format as the read                                         |

The REVIVED note of #7501 says how the shape is made: from the leaders (BEIR `data_loader.py`, trec_eval `get_trec_results.c`, ir_datasets, ir_measures, ranx), never from the copies. The copies then move onto it.

## Now, later, not here

| Now                                                                                             | Later                                                                                                                                 | Not here                                                               |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| TREC qrels: read, write                                                                         | a downloader of pinned Hugging Face revisions: 2 copies (retrieval-eval `HuggingFaceSource`, mteb `beir.ts:66-85`), waits for a third | a scorer of its own: the measures stay in `./ranking`                  |
| ranx's qrels JSON: read, write                                                                  | trec_eval's `-q` scores file (`measure query value`): 1 copy (retrieval-eval `ScoresFile`)                                            | the UMBRELA judge: #7691                                               |
| TREC run: read, write                                                                           | MTEB's JSON Lines qrels (`{"query-id","corpus-id","score"}`): `@zukhruf/mteb` reads them                                              | depth-k pooling over runs: #7502                                       |
| BEIR folder (`corpus.jsonl`, `queries.jsonl`, `qrels/<split>.tsv` or `qrels.json`): read, write | gzip input (`.gz`, as ranx and ir_measures read it)                                                                                   | checks across the files and a content snapshot: 1 copy, retrieval-eval |
| the samples of a run against its qrels, for `RunLog`                                            |                                                                                                                                       |                                                                        |
| the recipe: write TREC qrels and a run, read them back, score them with `./ranking`             |                                                                                                                                       |                                                                        |

## Order of work

0. **Rename the core's scorecard `Run`** ([design ADR 0007](adr/0007-a-trec-run-is-a-run-and-the-cores-scorecard-run-takes-another-name.md)). Ezz ruled the rename on 2026-12-07 and named the class `Experiment` on 2026-12-10, Braintrust's and LangSmith's word for one scored pass over a dataset. Done: `IdentifiedRun.run` is `IdentifiedExperiment.experiment`, `RunLog#run()` is `RunLog#experiment()`, and `runTests` and `runUnits` are `experimentTests` and `experimentUnits`, with no alias.
1. Move trec_eval's tie order out of `RankingComparer.#ids` (`src/ranking/ranking-comparer.ts:25-31`) into one private function of `./ranking`. `RankingComparer`, `run.ranked(query)` and `run.toTrec()` call it. It is the one rule that the run writer and the comparer share.
2. `Qrels`: TREC, BEIR TSV and ranx JSON, read and write.
3. `Run`: TREC read and write.
4. `RunSamples`.
5. `TestCollection`: the BEIR folder, with BEIR's qrels TSV or `qrels.json`.
6. Golden tests against trec_eval 10.0 (5a3423cf), pytrec_eval 0.5.11, ranx 0.3.21 and BEIR 2.2.0 (the Confirmation section of each ADR).
7. The recipe `docs/recipes/score-a-trec-run-against-its-qrels.md`, with its real output.
8. The docs move, as the banner says. The README sentences "It does not run the harness, load the dataset" (`packages/evals/README.md:3`, `:683`) change ([design ADR 0004](adr/0004-test-collection-files-live-in-ranking-the-subpath-of-the-ranked-list-answer.md)).
9. Release. Then each consumer moves in its own repo (see "Who uses each part").

## Read and write test collections (README section, draft)

A **test collection** is what a retrieval eval needs on disk: the **corpus** (the documents), the **queries** and the **qrels** (for each query, the grade of each judged document). A **run** is one system's ranked documents for each query. `./ranking` reads and writes them in the formats that the leaders read:

- **TREC files**, as trec_eval reads them ([design ADR 0005](adr/0005-trec-files-are-read-as-trec-eval-reads-them.md)): qrels lines `query 0 document grade`, run lines `query Q0 document rank score name`, with the fields split on any white space.
- **ranx's qrels JSON** ([design ADR 0008](adr/0008-qrels-on-disk-are-ranxs-qrels-json.md)): `{ query: { document: grade } }`. It is the on-disk qrels of an eval, as Ezz ruled on 2026-12-07.
- **BEIR folders**, as BEIR's `GenericDataLoader` reads them ([design ADR 0006](adr/0006-a-beir-folder-is-read-as-beirs-generic-data-loader-reads-it.md)): `corpus.jsonl`, `queries.jsonl` and `qrels/<split>.tsv`, or `qrels.json` in place of the TSV.

A run against its qrels gives the samples of a `RunLog` ([design ADR 0009](adr/0009-the-samples-of-a-run-take-a-scorer-and-name-trec-evals-query-set.md)). The caller names the query set: trec_eval's default, the intersection of the qrels and the run, or trec_eval's `-c`, every query of the qrels.

```ts
// Proposed API: no code exists yet.
import { readFile, writeFile } from 'node:fs/promises';

import { RunLog, ScorerSet } from '@zukhruf/evals';
import {
  NormalizedDcg,
  Qrels,
  RankingComparer,
  Run,
  RunSamples,
  TestCollection,
} from '@zukhruf/evals/ranking';

const qrels = Qrels.fromJson(await readFile('qrels.json', 'utf8'));
const run = Run.fromTrec(await readFile('bm25.run', 'utf8'));

await writeFile('qrels.txt', qrels.toTrec());
await writeFile('bm25.run', run.toTrec());

const log = new RunLog(
  { id: 'bm25-2026-12-10', label: run.name, createdAt: new Date() },
  new RunSamples(run, {
    qrels,
    scorer: new ScorerSet(
      { 'nDCG@10': new NormalizedDcg({ k: 10 }) },
      { comparer: new RankingComparer() },
    ),
    queries: 'complete', // trec_eval -c: a query the run lacks scores 0
  }),
);

const scifact = await TestCollection.read('scifact', {
  format: 'beir',
  split: 'test',
});
// scifact.corpus: Map<id, { title, text }>, scifact.queries: Map<id, text>, scifact.qrels: Qrels
```

### Signatures

```ts
// Proposed API: no code exists yet.

// One document of a run (ir_measures' ScoredDoc).
type ScoredDocument = { readonly id: string; readonly score: number };

// Query relevance judgments (trec_eval get_qrels.c, ranx Qrels).
class Qrels {
  constructor(grades: ReadonlyMap<string, ReadonlyMap<string, number>>);
  static fromTrec(text: string): Qrels; // query 0 document grade
  static fromBeir(tsv: string): Qrels; // a header, then query<TAB>document<TAB>grade
  static fromJson(text: string): Qrels; // ranx: { query: { document: grade } }
  readonly queries: ReadonlySet<string>;
  case(query: string): QrelsCase; // the case that RankingComparer scores, weight 1
  toTrec(): string;
  toBeir(): string;
  toJson(): string;
}

// One system's ranked documents for each query (ranx Run, trec_eval run_id).
class Run {
  constructor(
    documents: ReadonlyMap<string, readonly ScoredDocument[]>,
    options: { readonly name: string },
  );
  static fromTrec(text: string): Run; // the name of the last line
  readonly name: string;
  readonly queries: ReadonlySet<string>;
  ranked(query: string): readonly ScoredDocument[]; // trec_eval's order
  toTrec(): string; // trec_eval's order, rank = place + 1
}

// The samples of a run against its qrels (the shape of PromptfooSamples).
class RunSamples implements Iterable<
  Sample<readonly ScoredDocument[], QrelsCase>
> {
  constructor(
    run: Run,
    options: {
      readonly qrels: Qrels;
      readonly scorer: ScorecardScorer<QrelsCase>;
      readonly queries: 'intersection' | 'complete'; // trec_eval default | -c
    },
  );
}

// The corpus, the queries and the qrels of a retrieval eval (BEIR GenericDataLoader).
class TestCollection {
  constructor(parts: {
    readonly corpus: ReadonlyMap<
      string,
      { readonly title: string | undefined; readonly text: string }
    >;
    readonly queries: ReadonlyMap<string, string>;
    readonly qrels: Qrels;
  });
  static read(
    directory: string,
    options:
      | { readonly format: 'beir'; readonly split: string } // qrels/<split>.tsv
      | { readonly format: 'json' }, // qrels.json
  ): Promise<TestCollection>;
  readonly corpus: ReadonlyMap<
    string,
    { readonly title: string | undefined; readonly text: string }
  >;
  readonly queries: ReadonlyMap<string, string>;
  readonly qrels: Qrels;
  write(
    directory: string,
    options:
      | { readonly format: 'beir'; readonly split: string }
      | { readonly format: 'json' },
  ): Promise<void>;
}
```

### What each call does underneath

| Call                                              | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Qrels.fromTrec(text)`                            | skips blank lines and `#` lines; splits each other line on any white space (CRLF too) into exactly 4 fields; drops the iteration; a grade that is not a whole number is the `TypeError` of `QrelsCase`; a negative grade stays (unjudged); a pair listed twice is a `RangeError` (pytrec_eval); a file with no line is a `RangeError` (trec_eval)                                                                                                                                                                                                                                                                                                                    |
| `Qrels.fromBeir(tsv)`                             | skips the first line, whatever it holds, as BEIR's `next(reader)` does; splits each other line on a tab; the first three fields are the query, the document and the grade; the grade and pair rules of `fromTrec`                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Qrels.fromJson(text)`                            | `JSON.parse`, then an object of objects of whole-number grades; another JSON type is a `TypeError`; no query, or a query with no documents, is a `RangeError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `qrels.case(query)`                               | the `QrelsCase` of the query, with the weight 1; a query that the qrels lack is a `RangeError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `Run.fromTrec(text)`                              | skips blank lines and `#` lines; splits each other line on any white space into 6 fields or more, and ignores the fields after the sixth (trec_eval); drops the iteration and the rank; the score is a finite double (`1e-7` too); the name is the one of the last line, and other names on other lines are not refused (trec_eval); a document listed twice for a query is a `RangeError` (trec_eval)                                                                                                                                                                                                                                                               |
| `new Run(documents, { name })`                    | refuses with a `RangeError` a run with no query, a query with no documents, a document listed twice, a score that is not finite, and a name that is empty or holds white space                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `run.ranked(query)` / `run.toTrec()`              | trec_eval's order: the score from the highest, then the greater id by code points, the one rule that `RankingComparer` also applies (ranking ADR 0002); `toTrec` writes `query Q0 document rank score name`, rank = place + 1                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `qrels.toTrec()` / `toBeir()` / `toJson()`        | `query 0 document grade` lines / the header `query-id\tcorpus-id\tscore`, then tab rows / ranx's JSON with a 2-space indent; each ends with a newline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| any TREC or TSV writer                            | an id that holds white space (a tab or a line break for TSV) is a `RangeError`: no reader could read it back                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `new RunSamples(run, { qrels, scorer, queries })` | one answered sample for each query of the set, in the order of the qrels: its `test` is the query, its `epoch` 0, its `case` `qrels.case(query)`, its `answer` `run.ranked(query)`, its `scorecard` `scorer.score(answer, case)`. `'intersection'` takes the queries of both; `'complete'` takes each query of the qrels and gives a query that the run lacks the answer `[]`. A run file has no latency, so a sample has no call part ([core ADR 0012](../../adr/0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md)); a host that measured a latency for each query adds `{ call: { replayed: false, latencyMs } }` itself before it renders `Latency` |
| `TestCollection.read(directory, options)`         | reads `corpus.jsonl` (`_id`, `title` optional, `text`), `queries.jsonl` (`_id`, `text`), and `qrels/<split>.tsv` or `qrels.json`; ignores other fields, such as `metadata`; keeps only the queries that the qrels hold, as BEIR does; an `_id` that is not a JSON string is a `TypeError` (no cast); an `_id` listed twice is a `RangeError`                                                                                                                                                                                                                                                                                                                         |
| `testCollection.write(directory, options)`        | writes the same files; a document without a title is written without `title`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### Errors

| Error                      | When                                                                                                                                                                                                                                                                                                                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TypeError`                | a grade that is not a whole number (the class that `QrelsCase` throws, `src/ranking/qrels-case.ts:32-36`); a JSON value of another type, such as a `true` `_id` (a number `_id` is read as its string) or a qrels value that is not an object                                                                                    |
| `RangeError`               | a TREC line with too few fields (qrels: not 4); a score that is not a finite number; a pair, a run document or an `_id` listed twice; a file, run or qrels with no query; a query with no documents; an id with white space on write; a run name that is empty or holds white space; `qrels.case` of a query that the qrels lack |
| `SyntaxError`              | a line of `corpus.jsonl` or `queries.jsonl`, or a `qrels.json`, that is not JSON                                                                                                                                                                                                                                                 |
| the `fs` error (ENOENT, …) | a missing file, unwrapped (EAFP)                                                                                                                                                                                                                                                                                                 |

### What the package does not do

- **It writes no run from an order alone.** trec_eval needs a `sim` on each line (`get_trec_results.c:288`), and no leader writes a run without scores. A host that has only an order gives each document a score that falls with its place, such as `-place` ([design ADR 0005](adr/0005-trec-files-are-read-as-trec-eval-reads-them.md), rule 12).
- **It downloads no collection.** Two copies download pinned Hugging Face revisions (retrieval-eval `HuggingFaceSource`, mteb `beir.ts:66-85`). It waits for a third.
- **It writes no trec_eval `-q` scores file.** One copy (retrieval-eval `ScoresFile`).
- **It judges no document and pools no runs.** The UMBRELA judge is #7691, and depth-k pooling is #7502.
- **It weighs no query.** Each case weighs 1, as trec_eval's mean gives each query the same weight ([design ADR 0009](adr/0009-the-samples-of-a-run-take-a-scorer-and-name-trec-evals-query-set.md)).

### Who uses each part

| Consumer                                                      | How                                                                                                        | Replaces                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| retrieval-eval `packages/collection`                          | `TestCollection.read` with `{ format: 'beir', split }` or `{ format: 'json' }`; `Qrels.fromJson`, `toJson` | `CorpusFile`, `QueriesFile`, `QrelsJsonFile`, `QrelsTsvFile`, `BeirLayout`, `QrelsJsonLayout`. It keeps its checks across the files, its list of problems, the `FolderSource` snapshot and `HuggingFaceSource` (1 and 2 copies)                                                                      |
| retrieval-eval `packages/run`                                 | `Run`, `Run.fromTrec`, `run.toTrec()`                                                                      | `RunFile` (`run-file.ts:15-59`) with its copy of trec_eval's order (`:18-22`), and its `Run` type                                                                                                                                                                                                    |
| retrieval-eval `packages/score`                               | `RunSamples` with `queries: 'complete'`                                                                    | the loop of `run-scorer.ts:44-60`. It keeps `ScoresFile` (`-q`, 1 copy)                                                                                                                                                                                                                              |
| agent-plugin memory-curator `eval/data.ts`                    | `TestCollection.read` with `{ format: 'beir', split }`; `Run.fromTrec`                                     | `readCorpus`, `readQueries`, `readQrels`, `readRun` (`data.ts:71-161`), and the single-space split of `readRun`                                                                                                                                                                                      |
| agent-plugin memory-curator `eval/run.ts`                     | `new Run(...)`, `run.toTrec()`                                                                             | the run writer of `run.ts:209-214`. Its latencies in `costs/<id>.json` stay its own: it adds the call part to each sample                                                                                                                                                                            |
| agent-plugin memory-curator `eval/freeze.ts`, `eval/judge.ts` | `testCollection.write`, `qrels.toBeir()`                                                                   | the BEIR writers of `freeze.ts:55-67`, `:138-141` and `judge.ts:191-205`, and the white-space check of `freeze.ts:57-62`                                                                                                                                                                             |
| agent-plugin memory-curator `eval/score.ts`                   | `RunSamples` with `queries: 'complete'`; binary measures with `relevanceLevel: 2`                          | its samples of the old shape (`weight`, `latencyMs`, `call`, `score.ts:151-156`) and its second, 0/1 `QrelsCase` for the grade 2 and up (`score.ts:137-147`), which [ranking ADR 0005](../../adr/ranking/0005-a-binary-measure-reads-its-relevance-level-and-ndcg-reads-the-grade.md) makes needless |
| mteb `recipes/beir-keyword/beir.ts`                           | `TestCollection.read` with `{ format: 'beir', split }`                                                     | `corpus()`, `queries()`, `qrels()` (`beir.ts:89-127`) and the id cast of `:35`. It keeps `download()` (`:66-85`)                                                                                                                                                                                     |
| agent-backlog `apps/eval`                                     | `new Qrels(...)` from `vars.expected`, then `toJson()` and `toTrec()`; `new Run(...)`, `run.toTrec()`      | — (new). Its providers answer ids in order, best first (`apps/eval/README.md:42-45`), with no scores: it gives each id a score that falls with its place before it builds the `Run`                                                                                                                  |
| `@zukhruf/mteb` loader                                        | —                                                                                                          | — It keeps MTEB's JSON Lines qrels (later)                                                                                                                                                                                                                                                           |

### The same concepts in other systems

| Concept         | trec_eval                            | pytrec_eval                   | ir_measures        | ranx                           | BEIR                            |
| --------------- | ------------------------------------ | ----------------------------- | ------------------ | ------------------------------ | ------------------------------- |
| qrels           | `get_qrels.c`                        | `parse_qrel` → `{q:{d:int}}`  | `read_trec_qrels`  | `Qrels.from_file` (TREC, JSON) | `qrels/<split>.tsv`             |
| run             | `get_trec_results.c`                 | `parse_run` → `{q:{d:float}}` | `read_trec_run`    | `Run.from_file`, `Run.name`    | `save_runfile` / `load_runfile` |
| tie order       | `form_res_rels.c`: score, then docno | trec_eval's                   | stable, file order | `np.argsort`, reversed         | —                               |
| query set       | default (intersection) and `-c`      | the run's queries             | —                  | `make_comparable`              | —                               |
| test collection | —                                    | —                             | — (ir_datasets)    | —                              | `GenericDataLoader.load(split)` |

### Why no npm package does it

| Candidate                                            | Verdict                                                                                                                                                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retrieval-eval` 0.1.1 (Apache-2.0, 0 deps, 15/week) | reads a run by its rank column and drops the scores (trec_eval sorts by the score and ignores the rank); writes made-up scores; no BEIR corpus or queries reader; a RAG-chunk judgment model, not `QrelsCase` |
| `judgepool` 0.1.1                                    | a browser app, no exports                                                                                                                                                                                     |
| `trec-eval-wrapper` 1.1.0                            | last release 2016                                                                                                                                                                                             |
| Node built-ins, `@stdlib`                            | nothing (export scan; `keywords:stdlib` search)                                                                                                                                                               |

The npm `retrieval-eval` is not the local prototype repo `~/Desktop/experiments/retrieval-eval` of the consumer table.

### The recipe

`docs/recipes/score-a-trec-run-against-its-qrels.md` (Ezz's condition of 2026-12-07 in #7501). Its program writes TREC qrels and a TREC run with `qrels.toTrec()` and `run.toTrec()`, reads them back with `Qrels.fromTrec` and `Run.fromTrec`, scores them with `RunSamples` and `./ranking`'s measures in both query sets, and prints the mean of each measure. Its output is the output of a real run, and its "Things to know" give the query set and the tie order. The README's `## Documentation` links it.

### Terms for `CONTEXT.md`

- **Test collection**: the corpus, the queries and the qrels of a retrieval eval (Cranfield; TREC).
- **Qrels**: query relevance judgments: for each query, the whole-number grade of each judged document (trec_eval `get_qrels.c`). On disk, ranx's qrels JSON or TREC qrels lines.
- **Run**: one system's ranked documents, with their scores, for each query, and the run's name (trec_eval `run_id`, ranx `Run.name`). The core's class of scorecards is `Experiment` ([design ADR 0007](adr/0007-a-trec-run-is-a-run-and-the-cores-scorecard-run-takes-another-name.md)).
- **Query set**: the queries that a score of a run counts. trec_eval's default is the intersection of the qrels and the run; its `-c` is every query of the qrels.
- **trec_eval's order**: the order of the documents of a query: the score from the highest, then the greater id.
- **TREC file / BEIR folder**: the on-disk forms above.
