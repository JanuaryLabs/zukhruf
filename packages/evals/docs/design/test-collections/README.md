# Test collections in `@zukhruf/evals/ranking` — design for review

> **Design for review (zukhruf #7501).** No code exists yet. This page is the API on paper; each decision is an ADR in `adr/` beside it. After Ezz rules on each decision, the README section below moves into `packages/evals/README.md`, the terms into `CONTEXT.md`, the ADRs into `docs/adr/ranking/`, and this folder goes.

## Why

`./ranking` scores ranked lists as trec_eval and pytrec_eval do, but it reads none of the files that trec_eval, pytrec_eval, ir_measures, ranx and BEIR read. Each eval that has a test collection on disk writes its own reader (survey of the 16 evals on the devbox, 2026-12-07, `~/Desktop/January/research/reports/evals-on-this-device-test-collections.md`):

| Place                                                                                    | Reads                                                       | Writes                                                       |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------ |
| agent-plugin `skills/memory-curator/eval` (`data.ts`, `run.ts`, `freeze.ts`, `judge.ts`) | BEIR corpus, queries, qrels; TREC runs (split on one space) | BEIR corpus, queries, qrels; TREC runs                       |
| mteb `recipes/beir-keyword/beir.ts:89-127`                                               | BEIR corpus, queries, qrels                                 | —                                                            |
| `@zukhruf/mteb` loader (`retrieval-dataset-loaders.ts`)                                  | MTEB's JSON Lines variant of BEIR                           | —                                                            |
| agent-backlog `apps/eval` (#7501 data point)                                             | —                                                           | needs TREC qrels and runs for pytrec_eval, ir_measures, ranx |

Three places hold the BEIR reader: strike 3. A single-space split (memory-curator, BEIR's own `load_runfile`) reads a line written with two spaces or a tab silently wrong (probe in the survey); trec_eval and three of four libraries split on any white space.

## Now, later, never

| Now                                                            | Later                                                        | Never                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------ |
| TREC qrels: read, write                                        | MTEB's JSON Lines qrels (`{"query-id","corpus-id","score"}`) | a downloader (Hugging Face Hub, ir_datasets)           |
| TREC run: read, write                                          | gzip input (`.gz`, as ranx and ir_measures read)             | a scorer of its own (the measures stay in `./ranking`) |
| BEIR folder: corpus, queries, `qrels/<split>.tsv`: read, write |                                                              | pooling and judging (judgepool's job)                  |
| a run plus qrels as the samples of a `RunLog`                  |                                                              |                                                        |

## Read and write test collections (README section, draft)

A **test collection** is what a retrieval eval needs on disk: the **corpus** (the documents), the **queries** and the **qrels** (for each query, the grade of each judged document). A **run** is one system's ranked answer for every query. `./ranking` reads and writes them in the two formats that every leader reads:

- **TREC files**, as trec_eval reads them ([ranking ADR 0005](adr/0005-trec-files-are-read-as-trec-eval-reads-them.md)): qrels lines `query 0 document grade`, run lines `query Q0 document rank score tag`, fields split on any white space.
- **BEIR folders**, as BEIR's `GenericDataLoader` reads them ([ranking ADR 0006](adr/0006-a-beir-folder-is-read-as-beirs-generic-data-loader-reads-it.md)): `corpus.jsonl`, `queries.jsonl` and `qrels/<split>.tsv`.

```ts
import { Qrels, Rankings, TestCollection } from '@zukhruf/evals/ranking';

const qrels = Qrels.fromTrec(await readFile('qrels.txt', 'utf8'));
const run = Rankings.fromTrec(await readFile('bm25.run', 'utf8'));

await writeFile('bm25.run', run.toTrec('bm25'));
await writeFile('qrels.txt', qrels.toTrec());

const scifact = await TestCollection.read('scifact', { split: 'test' });
// scifact.corpus: Map<id, { title, text }>, scifact.queries: Map<id, text>, scifact.qrels: Qrels
```

### Signatures

```ts
class Qrels {
  static fromTrec(text: string): Qrels; // query 0 document grade
  static fromBeir(tsv: string): Qrels; // header, then query<TAB>document<TAB>grade
  constructor(grades: ReadonlyMap<string, ReadonlyMap<string, number>>);
  readonly queries: ReadonlySet<string>;
  case(query: string, weight: number): QrelsCase; // the case that RankingComparer scores
  toTrec(): string;
  toBeir(): string;
}

class Rankings {
  // a run: the ranked documents of each query
  static fromTrec(text: string): Rankings;
  constructor(
    scored: ReadonlyMap<string, readonly { id: string; score: number }[]>,
  );
  readonly queries: ReadonlySet<string>;
  ranked(query: string): readonly { id: string; score: number }[];
  toTrec(tag: string): string; // rank = place + 1, best score first
  samples(options: {
    qrels: Qrels;
    weight: (query: string) => number;
  }): Sample<readonly { id: string; score: number }[], QrelsCase>[];
}

class TestCollection {
  static read(
    directory: string,
    options: { split: string },
  ): Promise<TestCollection>;
  readonly corpus: ReadonlyMap<
    string,
    { title: string | undefined; text: string }
  >;
  readonly queries: ReadonlyMap<string, string>;
  readonly qrels: Qrels;
  write(directory: string, options: { split: string }): Promise<void>;
}
```

### What each call does underneath

| Call                                        | What happens                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Qrels.fromTrec(text)`                      | each non-blank line is split on any white space (CRLF too); fields 1, 3 and 4 are the query, the document and the grade; the grade must be a whole number (negative grades stay, as trec_eval keeps them as unjudged-like); a pair listed twice is a `RangeError`                                                                                                                                         |
| `Qrels.fromBeir(tsv)`                       | the first line is the header and is skipped, as BEIR's `next(reader)` does; each row splits on a tab; the grade must be a whole number (BEIR's `int(row[2])`)                                                                                                                                                                                                                                             |
| `Rankings.fromTrec(text)`                   | each line splits on any white space into at least 6 fields; the rank (field 4) and the tag are ignored; the score (field 5) is a double; a document listed twice for one query is a `RangeError`, as trec_eval refuses it; the order is left to `RankingComparer`, which applies trec_eval's order (ranking ADR 0002)                                                                                     |
| `rankings.toTrec(tag)`                      | each query's documents best score first (ties: the greater id first, as `RankingComparer` orders them), rank = place + 1, `Q0`, the tag on every line                                                                                                                                                                                                                                                     |
| `qrels.toTrec()` / `toBeir()`               | `query 0 document grade` lines / a header then tab rows                                                                                                                                                                                                                                                                                                                                                   |
| any writer                                  | an id or a tag that holds white space is a `RangeError`: no TREC reader could read it back                                                                                                                                                                                                                                                                                                                |
| `rankings.samples({ qrels, weight })`       | one answered sample per query of the run that the qrels hold, its case `qrels.case(query, weight(query))`; a run file has no latency, so its samples have no call ([core ADR 0012](../../adr/0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md)); a host that measured a latency per query adds `{ call: { replayed: false, latencyMs } }` to each sample itself before it renders `Latency` |
| `TestCollection.read(directory, { split })` | reads `corpus.jsonl` (`_id`, `title` optional, `text`), `queries.jsonl` (`_id`, `text`) and `qrels/<split>.tsv`; keeps only the queries that the qrels hold, as BEIR does; every id is a string (BEIR coerces)                                                                                                                                                                                            |

### Errors

| Error                      | When                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `RangeError`               | a grade that is not a whole number; a line with too few fields; a pair or a run document listed twice; an id or tag with white space on write |
| `SyntaxError`              | a line of `corpus.jsonl` or `queries.jsonl` that is not JSON                                                                                  |
| the `fs` error (ENOENT, …) | a missing file, unwrapped (EAFP)                                                                                                              |

### The same concepts in other systems

| Concept         | trec_eval            | pytrec_eval                   | ir_measures       | ranx              | BEIR                            |
| --------------- | -------------------- | ----------------------------- | ----------------- | ----------------- | ------------------------------- |
| qrels           | `get_qrels.c`        | `parse_qrel` → `{q:{d:int}}`  | `read_trec_qrels` | `Qrels.from_file` | `qrels/<split>.tsv`             |
| run             | `get_trec_results.c` | `parse_run` → `{q:{d:float}}` | `read_trec_run`   | `Run.from_file`   | `save_runfile` / `load_runfile` |
| test collection | —                    | —                             | — (ir_datasets)   | —                 | `GenericDataLoader.load(split)` |

### Why no npm package does it

| Candidate                                            | Verdict                                                                                                                                                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retrieval-eval` 0.1.1 (Apache-2.0, 0 deps, 15/week) | reads a run by its rank column and drops the scores (trec_eval sorts by the score and ignores the rank); writes made-up scores; no BEIR corpus or queries reader; a RAG-chunk judgment model, not `QrelsCase` |
| `judgepool` 0.1.1                                    | a browser app, no exports                                                                                                                                                                                     |
| `trec-eval-wrapper` 1.1.0                            | last release 2016                                                                                                                                                                                             |
| Node built-ins, `@stdlib`                            | nothing (export scan; `keywords:stdlib` search)                                                                                                                                                               |

### Who would use each part

| Consumer                         | Uses                                             | Replaces                                                                                               |
| -------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| agent-plugin memory-curator eval | `TestCollection`, `Qrels`, `Rankings`, `samples` | `data.ts` readers, the writers in `run.ts`, `freeze.ts`, `judge.ts`, the filler call in `score.ts:156` |
| mteb `recipes/beir-keyword`      | `TestCollection.read`                            | `beir.ts:89-127`                                                                                       |
| agent-backlog `apps/eval`        | `Qrels.toTrec`, `Rankings.toTrec`                | — (new)                                                                                                |

### Terms for `CONTEXT.md`

- **Test collection**: the corpus, the queries and the qrels of a retrieval eval (Cranfield; TREC).
- **Qrels**: query relevance judgments: for each query, the whole-number grade of each judged document.
- **Run**: one system's ranked documents for every query; `Rankings` in this package, because `Run` is the core's run of scorecards ([ranking ADR 0007](adr/0007-a-run-file-reads-into-rankings-because-run-is-the-cores-run-of-scorecards.md)).
- **TREC file / BEIR folder**: the two on-disk forms above.
