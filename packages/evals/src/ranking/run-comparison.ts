import { Linear, PercentileInterval } from '@zukhruf/statistics';

import { AllPairsVerdicts } from '../scoring/all-pairs-verdicts.ts';
import {
  type IdentifiedExperiment,
  ManyToOneVerdicts,
  type Score,
} from '../scoring/many-to-one-verdicts.ts';
import { PairedComparison } from '../scoring/paired-comparison.ts';
import type {
  AllPairsDesign,
  ComparisonResult,
  Coverage,
  Declared,
  ManyToOneDesign,
} from './comparison-result.ts';
import { RunScorecards } from './run-scorecards.ts';
import type { RunScores } from './run-scores.ts';

/**
 * Compares runs from their per-query scores, as ranx's `compare(qrels, runs,
 * metrics, stat_test)` does from the scores that it computes (ranking ADR
 * 0017): each run's `RunScorecards` an `Experiment`, one `PairedComparison` (a
 * paired bootstrap interval of the difference, 0.025 to 0.975, and a paired
 * permutation test's p), and the design's verdicts: one `ManyToOneVerdicts`
 * call, or one `AllPairsVerdicts` call for each measure.
 */
export class RunComparison {
  readonly #comparison: PairedComparison;

  constructor({
    resamples,
    randomIndex,
  }: {
    readonly resamples: number;
    readonly randomIndex: (n: number) => number;
  }) {
    this.#comparison = new PairedComparison({
      nResamples: resamples,
      randomIndex,
      interval: new PercentileInterval({
        low: 0.025,
        high: 0.975,
        method: new Linear(),
      }),
    });
  }

  /**
   * The verdicts of the design's runs, each found by `RunScores.run`, on the
   * design's measures only, each in the direction that `measures` gives it,
   * with the coverage of the design's runs in its order. A design's run with
   * no scores or no coverage, a design's measure with no direction or that a
   * run's scores lack, and a query that one run holds for a measure and
   * another does not, are each a TypeError that names them.
   */
  compare(
    declared: Declared & { readonly design: ManyToOneDesign | AllPairsDesign },
    scores: readonly RunScores[],
    measures: Readonly<Record<string, { readonly higherIsBetter: boolean }>>,
    coverage: Coverage,
  ): ComparisonResult {
    const { design } = declared;
    const compared =
      design.kind === 'many-to-one'
        ? [design.primary, ...design.secondaries]
        : design.measures;
    const systems =
      design.kind === 'many-to-one'
        ? [design.baseline, ...design.changes]
        : design.systems;
    const covered: Coverage = {
      k: coverage.k,
      unjudged: Object.fromEntries(
        systems.map((system) => {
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
      return cut(found, compared);
    };
    const first = cutScores(
      design.kind === 'many-to-one' ? design.baseline : design.systems[0],
    );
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

    if (design.kind === 'many-to-one') {
      const [change, ...changes] = design.changes;
      return {
        ...declared,
        design,
        coverage: covered,
        verdicts: new ManyToOneVerdicts({
          primary: score(design.primary),
          secondaries: design.secondaries.map(score),
          comparison: this.#comparison,
        }).verdicts({
          baseline: identified(design.baseline),
          changes: [identified(change), ...changes.map(identified)],
        }),
      };
    }
    const [one, two, ...more] = design.systems;
    const experiments: readonly [
      IdentifiedExperiment,
      IdentifiedExperiment,
      ...IdentifiedExperiment[],
    ] = [identified(one), identified(two), ...more.map(identified)];
    return {
      ...declared,
      design,
      coverage: covered,
      families: design.measures.map((measure) => ({
        measure,
        pairs: new AllPairsVerdicts({
          score: score(measure),
          comparison: this.#comparison,
        }).verdicts(experiments),
      })),
    };
  }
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
