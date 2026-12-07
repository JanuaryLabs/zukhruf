# A run file reads into Rankings, because Run is the core's run of scorecards

Status: Proposed 2026-12-07 (backlog #7501), for Ezz's review.

trec_eval, ir_measures and ranx call one system's ranked answer for every query a run (ranx `Run`). This package's core already exports `Run` (`scoring/run.ts:14`): the scorecards of a run's tests, which `PairedBootstrap` compares. A second `Run` in `./ranking` would give one name two meanings in one package.

## Decision

The class is `Rankings`: the rankings of every query of a run, the plural of the existing `Ranking` (one query's ranked list), as a collection. The glossary says that `Rankings` is what TREC calls a run.

## Considered Options

- **`Run` in `./ranking`.** Clashes with the core's `Run`.
- **`TrecRun`.** Names the class after one file format, while the class holds the data and the format is one method.
- **`RankedRun` / `ScoredRun`.** New words with no leader.
- **`Rankings`.** This option is proposed.
