import {
  ConfidenceInterval,
  InvertedCdf,
  PercentileInterval,
} from '@zukhruf/statistics';

import type { AnswerRow } from './answer-key.ts';
import type { Partition } from './metrics/contingency.ts';
import { mainScore } from './metrics/metrics.ts';
import { at, lookUp } from './present.ts';
import { partitions } from './score.ts';

// The 2.5th and 97.5th percentiles of the resampled differences, with the
// difference on the reports as they are (run - latest) and how it was drawn.
export class Interval extends ConfidenceInterval {
  readonly observed: number;
  // The number of units. A design that joins many gold events makes few
  // units, and with one unit every replicate is the observed change.
  readonly blocks: number;
  readonly replicates: number;
  readonly seed: number;

  constructor(options: {
    readonly observed: number;
    readonly low: number;
    readonly high: number;
    readonly blocks: number;
    readonly replicates: number;
    readonly seed: number;
  }) {
    super(options.low, options.high);
    this.observed = options.observed;
    this.blocks = options.blocks;
    this.replicates = options.replicates;
    this.seed = options.seed;
  }
}

// The nearest-rank 2.5th and 97.5th percentiles: numpy's inverted_cdf.
const NEAREST_RANK = new PercentileInterval({
  low: 0.025,
  high: 0.975,
  method: new InvertedCdf(),
});

// The paired cluster bootstrap of the difference of a statistic between two
// partitions of the same reports (Efron and Tibshirani 1993, the percentile
// interval; Koehn 2004 and Dror et al. 2018 for the paired form in NLP).
// Each replicate draws as many units as there are, with replacement, and
// scores both partitions on the same draw.
//
// The unit is a block of gold events: the smallest group of whole gold
// events that neither partition joins to a report outside the group. The
// reports of one gold event are not independent, and a false join ties two
// gold events too. Thus a copy of a block is independent of every other
// copy, and a replicate scores each false join and false split as the
// reports have it. When neither partition joins two gold events, each block
// is one gold event. (A unit of one gold event would lose, in each extra
// copy, the false joins with events that were drawn fewer times; on
// anthropic-outlets that moved the whole interval of 3152 - 3130 below the
// observed change.)
export function pairedBootstrap(options: {
  readonly gold: Partition;
  readonly run: Partition;
  readonly latest: Partition;
  readonly statistic: (key: Partition, response: Partition) => number;
  readonly replicates: number;
  readonly seed: number;
}): Interval {
  const { gold, run, latest, statistic, replicates, seed } = options;
  const blocks = new Blocks(gold, [run, latest]);
  const random = mulberry32(seed);
  const differences: number[] = [];
  for (let replicate = 0; replicate < replicates; replicate++) {
    const copy = blocks.draw(random);
    const key = copy(gold);
    differences.push(statistic(key, copy(run)) - statistic(key, copy(latest)));
  }
  const { low, high } = NEAREST_RANK.of(differences);
  return new Interval({
    observed: statistic(gold, run) - statistic(gold, latest),
    low,
    high,
    blocks: blocks.count,
    replicates,
    seed,
  });
}

// The change of the main score of a design against another design, on the
// reports that both partitions hold (#3182). The seed is fixed, so a run
// gives the same interval each time.
export function changeOfMainScore(
  rows: readonly AnswerRow[],
  run: Partition,
  latest: Partition,
): Interval {
  const both = rows.filter((row) => run.has(row.id) && latest.has(row.id));
  const { gold, predicted } = partitions(both, run);
  return pairedBootstrap({
    gold,
    run: predicted,
    latest: partitions(both, latest).predicted,
    statistic: mainScore,
    replicates: 2000,
    seed: 3182,
  });
}

// The units of the bootstrap. The reports of each block are a connected
// component of the reports, where two reports connect when one partition
// puts them in one group.
class Blocks {
  readonly #reports: string[][];

  constructor(gold: Partition, others: readonly Partition[]) {
    const parent = new Map([...gold.keys()].map((id) => [id, id]));
    const root = (id: string): string => {
      let top = id;
      for (
        let next = lookUp(parent, top);
        next !== top;
        next = lookUp(parent, top)
      )
        top = next;
      parent.set(id, top);
      return top;
    };
    for (const partition of [gold, ...others]) {
      const first = new Map<string, string>();
      for (const id of gold.keys()) {
        const group = lookUp(partition, id);
        const seen = first.get(group);
        if (seen === undefined) first.set(group, id);
        else parent.set(root(id), root(seen));
      }
    }
    this.#reports = [...Map.groupBy(gold.keys(), root).values()];
  }

  get count(): number {
    return this.#reports.length;
  }

  // One replicate: as many blocks as there are, drawn with replacement. It
  // copies a partition onto the drawn blocks: each copy of a report is a
  // mention of its own, and each copy of a group an entity of its own.
  draw(random: () => number): (partition: Partition) => Partition {
    const blocks = this.#reports.map((reports) => ({ reports, copies: 0 }));
    for (let draw = 0; draw < this.count; draw++)
      at(blocks, Math.floor(random() * this.count)).copies++;
    return (partition) => {
      const copied = new Map<string, string>();
      for (const { reports, copies } of blocks)
        for (let copy = 1; copy <= copies; copy++)
          for (const id of reports)
            copied.set(
              `${id}\u0000${copy}`,
              `${lookUp(partition, id)}\u0000${copy}`,
            );
      return copied;
    };
  }
}

// Mulberry32 (Tommy Ettinger, 2017): a seeded 32-bit generator, so that a
// run gives the same interval each time.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
