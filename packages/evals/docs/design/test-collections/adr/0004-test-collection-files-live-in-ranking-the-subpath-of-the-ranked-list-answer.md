# Test-collection files live in ./ranking, the subpath of the ranked-list answer

Status: Proposed 2026-12-07 (backlog #7501), for Ezz's review.

[Package ADR 0001](../../../adr/0001-one-package-with-a-subpath-for-each-shape-of-answer.md) gives one subpath to each shape of answer. Qrels and runs are the inputs and answers of the ranked-list shape: `QrelsCase` already holds one query's qrels and `RankingComparer` one query's ranked list. The survey of the devbox evals (2026-12-07) finds TREC and BEIR files only beside ranking evals.

## Decision

`Qrels`, `Rankings` and `TestCollection` are exports of `@zukhruf/evals/ranking`. No new subpath.

## Considered Options

- **A new subpath `./collection`.** It would split one shape over two subpaths and break package ADR 0001, which maps subpaths to shapes of answer, not to file formats.
- **A new package.** The readers return `QrelsCase` and feed `RunLog`, so they depend on the package; a package of its own would only re-export it.
- **In ./ranking.** This option is proposed.

## Consequences

- `./ranking` gains `node:fs/promises` use in `TestCollection` (read and write); the string parsers stay pure.
