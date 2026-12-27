# Test-collection files live in ./ranking, the subpath of the ranked-list answer

Superseded in part on 2026-12-27 (#11270) for `TestCollection` and the files of a corpus and of queries. The collection, its files and its pool are in [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme). `Qrels`, `Run` and `RunSamples` are still exports of `./ranking`, with no new subpath ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)).

Status: Accepted 2026-12-10 by Ezz ("Build it", backlog #7501).

Decision-makers: Ezz, on the home of the work ("Revive all of #7501", 2026-12-10: the REVIVED note of #7501 puts the item back in `@zukhruf/evals`); the zukhruf session 0271221c, on the subpath, from package ADR 0001 and the copies below.

A **test collection** is the corpus, the queries and the qrels of a retrieval eval (Cranfield; TREC). A **run** is one system's ranked documents for each query. trec_eval, pytrec_eval, ir_measures, ranx and BEIR read them from files. `@zukhruf/evals/ranking` scores ranked lists as these tools do, but it reads none of their files.

[Package ADR 0001](../0001-one-package-with-a-subpath-for-each-shape-of-answer.md) gives one subpath to each shape of answer. Qrels and runs are the input and the answer of the ranked-list shape: `QrelsCase` holds the qrels of one query, and `RankingComparer` reads the ranked list of one query.

The home moved three times in #7501:

- 2026-12-07: Ezz ruled `@zukhruf/evals/retrieval`, a new subpath (torchmetrics' `retrieval/`).
- 2026-12-07, the same day: Ezz superseded it. Nothing was built in packages. retrieval-eval became the prototype repo.
- 2026-12-10, the REVIVED note: Ezz reversed the drop for the whole item. BEIR reading is at strike 3, and agent-backlog `apps/eval` waits on TREC files. The work is in `@zukhruf/evals`, and the shape comes from the leaders, not from the copies.

## Decision

`Qrels`, `Run`, `RunSamples` and `TestCollection` are exports of `@zukhruf/evals/ranking`. The package gets no new subpath.

## Considered Options

- **`./retrieval`, Ezz's ruling of 2026-12-07 morning.** He superseded it the same day. A second subpath for the ranked-list shape would split one shape over two subpaths, against package ADR 0001.
- **A new subpath `./collection`.** It maps a subpath to a file format, not to a shape of answer. Package ADR 0001 maps subpaths to shapes.
- **A new package.** The readers give `QrelsCase` and feed `RunLog`. A package of its own would depend on `@zukhruf/evals` for both and add nothing.
- **An npm package.** None reads these files as their owners do (the search of 2026-12-07): `retrieval-eval` 0.1.1 reads a run by its rank column and drops the scores, where trec_eval sorts by the score and ignores the rank, writes made-up scores, has no BEIR corpus or queries reader, and judges RAG chunks, not `QrelsCase`; `judgepool` 0.1.1 is a browser app with no exports; `trec-eval-wrapper` 1.1.0 was last released in 2016. Node's built-ins and `@stdlib` have nothing.
- **In ./ranking.** This option is chosen.

## Consequences

- `./ranking` uses `node:fs/promises` in `TestCollection` only. The text parsers and writers of `Qrels` and `Run` stay pure functions of strings.
- The README sentence "It does not run the harness, load the dataset or store the results" (`packages/evals/README.md:3`, `:683`) changes. The package reads and writes the files of a test collection. It still downloads no collection, runs no system and judges no document, so package ADR 0001 rule 6 ("no benchmark, no runner and no LLM judge") stays true.

## Confirmation

- The tests of `Qrels`, `Run`, `RunSamples` and `TestCollection` import them from the entry of `./ranking` (`src/ranking/index.ts`), and `src/import-paths.test.ts` imports `@zukhruf/evals/ranking` with no peer of a family installed.
- The copies by knowledge (research report `~/.claude/scratch/research/evals-test-collections-refresh.md`, K1 to K3): the BEIR corpus, queries and qrels readers are in retrieval-eval `packages/collection/src/files/`, agent-plugin `skills/memory-curator/eval/data.ts:71-144` and mteb `recipes/beir-keyword/beir.ts:89-127`. That is strike 3.
