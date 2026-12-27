import { byName } from '../scoring/by-name.ts';
import type { Score } from '../scoring/many-to-one-verdicts.ts';
import type {
  AllPairsDesign,
  ComparisonResult,
  Coverage,
  Declared,
  ManyToOneDesign,
} from './comparison-result.ts';
import { ComparisonDesign } from './designs.ts';
import {
  marginalInterval,
  runExperiments,
  seededComparison,
} from './paired-runs.ts';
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
 * design's measures only, each in the direction of the score of `measures`
 * that has its name (a `Measure` of ./ranking is such a score), with the
 * coverage of the design's runs in its order. A design's run with no scores or
 * no coverage, a design's measure that no score of `measures` names or that a
 * run's scores lack, and a query that one run holds for a measure and another
 * does not, are each a TypeError that names them; `measures` naming one score
 * twice and an empty query id of a compared run and measure are each a
 * RangeError.
 */
export function compareRuns(
  declared: Declared & { readonly design: ManyToOneDesign | AllPairsDesign },
  scores: readonly RunScores[],
  measures: readonly Score[],
  coverage: Coverage,
): ComparisonResult {
  const named = byName(measures);
  const comparison = seededComparison(declared.test);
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
  const identified = runExperiments(
    declared.comparison,
    scores,
    design.systems,
    design.measures,
  );
  const score = (name: string): Score => {
    const measure = named.get(name);
    if (measure === undefined)
      throw new TypeError(
        `${declared.comparison} compares ${name}, and no measure is of it; measures: ${[...named.keys()].join(', ')}`,
      );
    return { name, higherIsBetter: measure.higherIsBetter };
  };
  return {
    ...declared,
    test: { ...declared.test, interval: marginalInterval },
    coverage: covered,
    ...design.verdicts(comparison, { experiment: identified, score }),
  };
}
