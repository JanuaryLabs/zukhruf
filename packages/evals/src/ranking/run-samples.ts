import type { Sample } from '../scoring/run-log.ts';
import type { ScorecardScorer } from '../scoring/scorecard-scorer.ts';
import type { QrelsCase } from './qrels-case.ts';
import type { Qrels } from './qrels.ts';
import type { Run } from './run.ts';
import type { ScoredDocument } from './scored-document.ts';

/**
 * The samples of a run against its qrels, for new RunLog(info, samples)
 * (ranking ADR 0011): one answered sample for each query of the query set,
 * in the order of the qrels, scored by the scorer. A query of the run that
 * the qrels lack is in neither set, as trec_eval scores it in neither. A run
 * file holds no latency, so a sample has no call part (core ADR 0012).
 */
export class RunSamples implements Iterable<
  Sample<readonly ScoredDocument[], QrelsCase>
> {
  readonly #samples: readonly Sample<readonly ScoredDocument[], QrelsCase>[];

  constructor(
    run: Run,
    {
      qrels,
      scorer,
      queries,
    }: {
      readonly qrels: Qrels;
      readonly scorer: ScorecardScorer<QrelsCase>;
      // The query set, in the words of trec_eval's help (trec_eval.c:46-52):
      // its default, the queries of the qrels that the run holds, or its -c,
      // every query of the qrels, where a query that the run lacks is an
      // empty ranking. No default (ranking ADR 0011).
      readonly queries: 'intersection' | 'complete';
    },
  ) {
    const counted = [...qrels.queries].filter(
      (query) => queries === 'complete' || run.queries.has(query),
    );
    this.#samples = counted.map((query) => {
      const testCase = qrels.case(query);
      const answer = run.queries.has(query) ? run.ranked(query) : [];
      return {
        test: query,
        epoch: 0,
        case: testCase,
        scorecard: scorer.score(answer, testCase),
        metadata: {},
        outcome: 'answered',
        answer,
      };
    });
  }

  [Symbol.iterator](): Iterator<Sample<readonly ScoredDocument[], QrelsCase>> {
    return this.#samples.values();
  }
}
