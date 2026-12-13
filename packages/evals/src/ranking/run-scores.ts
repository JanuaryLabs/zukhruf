/**
 * The value of each measure for each query of one run, and the run's name:
 * the lines of trec_eval's `-q` output, as `TrecRes` reads and writes them.
 * `scores` is measure → query → value, ranx's `Run.scores`.
 */
export type RunScores = {
  readonly run: string;
  readonly scores: ReadonlyMap<string, ReadonlyMap<string, number>>;
};

/**
 * What `RelevanceEvaluator.evaluate` gives for one run: its scores, and the
 * mean of each measure over the queries, ranx's `Run.mean_scores`, through
 * `Totals` (CPython's `sum`, ranking ADR 0001).
 */
export type RunEvaluation = RunScores & {
  readonly meanScores: ReadonlyMap<string, number>;
};
