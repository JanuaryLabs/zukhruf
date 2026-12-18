import { hash } from 'node:crypto';

import { defaultRng } from '@zukhruf/random';
import { Linear, PercentileInterval } from '@zukhruf/statistics';

import {
  type IdentifiedExperiment,
  PairedComparison,
} from '../scoring/paired-comparison.ts';
import type { Declared, MarginalInterval } from './comparison-result.ts';
import { RunScorecards } from './run-scorecards.ts';
import type { RunScores } from './run-scores.ts';

// The marginal interval of every paired test of runs: the percentile interval
// at 0.025 and 0.975, its quantiles read as numpy.quantile's linear method.
const quantile = new Linear();
const interval = new PercentileInterval({
  low: 0.025,
  high: 0.975,
  method: quantile,
});

// That interval as a comparison names it in its test, as
// scipy.stats.bootstrap names it. compareRuns reads it; the package does not
// export it.
export const marginalInterval: MarginalInterval = {
  method: 'percentile',
  level: interval.level,
  quantile: quantile.name,
};

// The paired test of runs that a declaration's test gives: the resamples, and
// for each verdict its own NumPy generator, default_rng of the SHA-256 of the
// JSON [seed, baseline, change, measure] read as a big-endian integer (#8224),
// with the marginal interval. compareRuns and decideRuns compare through it;
// the package does not export it.
export function seededComparison(test: Declared['test']): PairedComparison {
  return new PairedComparison({
    nResamples: test.resamples,
    stream: ({ baseline, change, name }) => {
      const generator = defaultRng(
        BigInt(
          `0x${hash('sha256', JSON.stringify([test.seed, baseline, change, name]))}`,
        ),
      );
      return (n) => {
        const [index] = generator.integers(0, n, 1);
        if (index === undefined)
          throw new RangeError(`The generator gave no integer below ${n}`);
        return index;
      };
    },
    interval,
  });
}

// Each run that subject compares as an experiment, from its scores cut to the
// measures: each query a test of weight 1 (RunScorecards). The first run's
// scores are found at once; a run with no scores, a run that lacks a measure
// and a run over other queries than the first's are each a TypeError that
// names them. compareRuns and decideRuns read their runs through it; the
// package does not export it.
export function runExperiments(
  subject: string,
  scores: readonly RunScores[],
  systems: readonly [string, ...string[]],
  measures: readonly string[],
): (system: string) => IdentifiedExperiment {
  const cutScores = (system: string): RunScores => {
    const found = scores.find(({ run }) => run === system);
    if (found === undefined)
      throw new TypeError(
        `${subject} compares ${system}, and no scores are of it; scores of: ${scores.map(({ run }) => run).join(', ')}`,
      );
    return cut(found, measures);
  };
  const first = cutScores(systems[0]);
  return (system) => {
    const each = system === first.run ? first : cutScores(system);
    assertSameQueries(first, each);
    return {
      id: system,
      experiment: new RunScorecards(each).experiment(),
    };
  };
}

// A run's scores hold every measure of its evaluation; a design compares some.
function cut(scores: RunScores, measures: readonly string[]): RunScores {
  return {
    run: scores.run,
    scores: new Map(
      measures.map((measure) => [measure, measureQueries(scores, measure)]),
    ),
  };
}

function measureQueries(
  { run, scores }: RunScores,
  measure: string,
): ReadonlyMap<string, number> {
  const queries = scores.get(measure);
  if (queries === undefined)
    throw new TypeError(`${run} holds no ${measure} scores`);
  return queries;
}

// PairedComparison checks the queries of all measures together; this names the
// measure that lacks a query. Both runs are cut to the same measures.
function assertSameQueries(baseline: RunScores, change: RunScores): void {
  const queries: string[] = [];
  for (const [measure, inBaseline] of baseline.scores) {
    const inChange = measureQueries(change, measure);
    queries.push(
      ...[...inBaseline.keys(), ...inChange.keys()]
        .filter((query) => !inBaseline.has(query) || !inChange.has(query))
        .map((query) => `${measure} ${query}`),
    );
  }
  if (queries.length > 0)
    throw new TypeError(
      `${baseline.run} and ${change.run} must hold the same queries for each measure; not in both: ${queries.join(', ')}`,
    );
}
