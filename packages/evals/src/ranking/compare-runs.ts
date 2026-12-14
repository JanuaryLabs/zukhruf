import { hash } from 'node:crypto';

import { defaultRng } from '@zukhruf/random';
import { Linear, PercentileInterval } from '@zukhruf/statistics';

import type { Score } from '../scoring/many-to-one-verdicts.ts';
import {
  type IdentifiedExperiment,
  PairedComparison,
} from '../scoring/paired-comparison.ts';
import type {
  AllPairsDesign,
  ComparisonResult,
  Coverage,
  Declared,
  ManyToOneDesign,
} from './comparison-result.ts';
import { ComparisonDesign } from './designs.ts';
import { RunScorecards } from './run-scorecards.ts';
import type { RunScores } from './run-scores.ts';

/**
 * Compares runs from their per-query scores, as ranx's `compare(qrels, runs,
 * metrics, stat_test)` does from the scores that it computes (ranking ADR
 * 0017): each run's `RunScorecards` an `Experiment`, one `PairedComparison` (a
 * paired bootstrap interval of the difference, 0.025 to 0.975, and a paired
 * permutation test's p), and the verdicts of the declared design's strategy,
 * built with that test (./designs.ts): the strategy names the runs and the
 * measures that it compares, and this Facade turns those runs' scores into
 * experiments and never reads the design's kind (#8245). A many-to-one design
 * is one `ManyToOneVerdicts` call, an all-pairs design one `AllPairsVerdicts`
 * call for each measure. The resamples and the seed are the declaration's
 * `test`, and the comparison reads them from nowhere else (#8245).
 *
 * Each verdict draws from its own NumPy generator, seeded by the seed and the
 * names of the verdict (#8224): `default_rng` of the SHA-256 of the JSON
 * `[seed, baseline, change, measure]`, read as a big-endian integer. So a
 * verdict depends on its two runs' scores of its measure and the seed only, and
 * declaring another measure or run moves no other verdict. In Python:
 * `default_rng(int.from_bytes(sha256(json.dumps([seed, baseline, change,
 * measure], separators=(",", ":"), ensure_ascii=False).encode()).digest(),
 * "big"))`. An all-pairs pair's baseline is its first run and its change its
 * second.
 *
 * The verdicts are of the design's runs, each found by `RunScores.run`, on the
 * design's measures only, each in the direction that `measures` gives it, with
 * the coverage of the design's runs in its order. A design's run with no
 * scores or no coverage, a design's measure with no direction or that a run's
 * scores lack, and a query that one run holds for a measure and another does
 * not, are each a TypeError that names them.
 */
export function compareRuns(
  declared: Declared & { readonly design: ManyToOneDesign | AllPairsDesign },
  scores: readonly RunScores[],
  measures: Readonly<Record<string, { readonly higherIsBetter: boolean }>>,
  coverage: Coverage,
): ComparisonResult {
  const { test } = declared;
  const comparison = new PairedComparison({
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
    interval: new PercentileInterval({
      low: 0.025,
      high: 0.975,
      method: new Linear(),
    }),
  });
  const design = ComparisonDesign.from(declared.design);
  const covered: Coverage = {
    k: coverage.k,
    unjudged: Object.fromEntries(
      design.systems.map((system) => {
        const unjudged = coverage.unjudged[system];
        if (unjudged === undefined)
          throw new TypeError(
            `${declared.comparison} compares ${system}, and no coverage is of it; coverage of: ${Object.keys(coverage.unjudged).join(', ')}`,
          );
        return [system, unjudged];
      }),
    ),
  };
  const cutScores = (system: string): RunScores => {
    const found = scores.find(({ run }) => run === system);
    if (found === undefined)
      throw new TypeError(
        `${declared.comparison} compares ${system}, and no scores are of it; scores of: ${scores.map(({ run }) => run).join(', ')}`,
      );
    return cut(found, design.measures);
  };
  const first = cutScores(design.systems[0]);
  const identified = (system: string): IdentifiedExperiment => {
    const each = system === first.run ? first : cutScores(system);
    assertSameQueries(first, each);
    return {
      id: system,
      experiment: new RunScorecards(each).experiment(),
    };
  };
  const score = (name: string): Score => {
    const measure = measures[name];
    if (measure === undefined)
      throw new TypeError(
        `${declared.comparison} compares ${name}, and no measure is of it; measures: ${Object.keys(measures).join(', ')}`,
      );
    return { name, higherIsBetter: measure.higherIsBetter };
  };
  return {
    ...declared,
    coverage: covered,
    ...design.verdicts(comparison, { experiment: identified, score }),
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
