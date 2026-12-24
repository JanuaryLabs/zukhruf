import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import type { Design } from '../src/index.ts';
import type { Interval } from './bootstrap.ts';
import { design } from './design.ts';
import { METRICS_VERSION } from './metrics/metrics.ts';

// Each object of the scoreboard is strict, because the runner writes the file
// again with a new entry: a field that is not here would be lost.
const rounded = z.strictObject({
  precision: z.number(),
  recall: z.number(),
  f1: z.number(),
  f05: z.number(),
});

// The scores of one accepted design on one set, rounded to 3 decimals.
const setEntry = z.strictObject({
  role: z.enum(['training', 'regression', 'exam']),
  labelsSha256: z.string(),
  reports: z.number(),
  muc: rounded,
  bCubed: rounded,
  ceafE: rounded,
  blanc: rounded,
  pair: rounded,
  // conll.f05 is the main score.
  conll: z.strictObject({ f1: z.number(), f05: z.number() }),
});
export type SetEntry = z.infer<typeof setEntry>;

// What a design name stands for (#3183): the commit that holds the detector,
// and the design that the detector ran.
const pin = z.strictObject({ commit: z.string(), design });
export type Pin = z.infer<typeof pin>;

const entry = z.strictObject({
  // The name of the design, for example the research round that froze it.
  design: z.string(),
  acceptedAt: z.string(),
  // The METRICS_VERSION that the scores were made with.
  metricsVersion: z.number(),
  pin,
  // How the scores were made, when not by `--accept` of the runner.
  note: z.string().exactOptional(),
  sets: z.record(z.string(), setEntry),
});
export type Entry = z.infer<typeof entry>;

const scoreboardFile = z.strictObject({ entries: z.array(entry) });

// The accepted designs, the oldest first. A new design becomes an entry
// only when the runner is asked to accept it.
export class Scoreboard {
  readonly entries: readonly Entry[];

  constructor(entries: readonly Entry[]) {
    this.entries = entries;
  }

  // The latest accepted entry that scored the set. Its scores must be of
  // this metric version, or no change can be computed against them.
  latest(
    set: string,
  ): { readonly entry: Entry; readonly score: SetEntry } | null {
    const entry = this.entries.findLast((candidate) => set in candidate.sets);
    const score = entry?.sets[set];
    if (entry === undefined || score === undefined) return null;
    if (entry.metricsVersion !== METRICS_VERSION)
      throw new Error(
        `Design ${entry.design} has scores of metric version ${entry.metricsVersion}, and this runner computes version ${METRICS_VERSION}. Score design ${entry.design} again with these metrics first.`,
      );
    return { entry, score };
  }

  // Why the set must not be accepted, or null. On a regression set, a design
  // is worse than the latest accepted design only when the whole 95%
  // interval of the change of the main score is below 0 (#3182). A score on
  // other labels compares nothing.
  worse(set: string, score: SetEntry, change: Interval): string | null {
    const latest = this.latest(set);
    if (
      score.role !== 'regression' ||
      latest?.score.labelsSha256 !== score.labelsSha256 ||
      change.high >= 0
    )
      return null;
    return `${set} is a regression set, and the whole 95% interval of the change of its CoNLL F0.5 against design ${latest.entry.design} is below 0 (${change.low.toFixed(3)} to ${change.high.toFixed(3)}).`;
  }

  // A design name stands for one design: a name that is in the scoreboard
  // cannot be accepted again.
  with(entry: Entry): Scoreboard {
    const same = this.entries.find(
      (candidate) => candidate.design === entry.design,
    );
    if (same !== undefined)
      throw new Error(
        sameDesign(same.pin.design, entry.pin.design)
          ? `Design ${entry.design} is accepted already, with this design.`
          : `Design ${entry.design} is accepted already with another design. Give the new design its own name.`,
      );
    return new Scoreboard([...this.entries, entry]);
  }

  // The accepted entry of the design, or null.
  entry(design: Design): Entry | null {
    return (
      this.entries.findLast((entry) => sameDesign(entry.pin.design, design)) ??
      null
    );
  }
}

// eval/scoreboard.json, which holds the scoreboard.
export class ScoreboardFile {
  readonly #path = join(import.meta.dirname, 'scoreboard.json');

  read(): Scoreboard {
    const { entries } = scoreboardFile.parse(
      JSON.parse(readFileSync(this.#path, 'utf8')),
    );
    return new Scoreboard(entries);
  }

  write(scoreboard: Scoreboard): void {
    writeFileSync(
      this.#path,
      `${JSON.stringify({ entries: scoreboard.entries }, null, 2)}\n`,
    );
  }
}

function sameDesign(a: Design, b: Design): boolean {
  return isDeepStrictEqual(a, b);
}
