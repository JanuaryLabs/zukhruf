import type { AnswerRow, Text } from '../answer-key.ts';
import { lookUp } from '../present.ts';
import type { FoldRule } from './rule.ts';

// The labelled reports of one set, with their texts.
export type LoadedSet = {
  readonly name: string;
  readonly rows: readonly AnswerRow[];
  readonly texts: ReadonlyMap<string, Text>;
};

export type Fold = LoadedSet & {
  readonly family: string;
  // The sets that the rows of the fold come from.
  readonly sets: readonly string[];
};

// The sets that the fit loaded, by name.
export class LoadedSets extends Map<string, LoadedSet> {
  // The folds of each family, in the order of the rules.
  folds(rules: readonly FoldRule[]): Fold[] {
    return rules.flatMap((rule) => {
      const loaded = rule.sets.map((name) => {
        const set = this.get(name);
        if (set === undefined)
          throw new Error(`The fit loaded no set ${name}.`);
        return set;
      });
      const rows = loaded.flatMap((set) => set.rows);
      const texts = new Map(loaded.flatMap((set) => [...set.texts]));
      const split = splitBy(rule, rows);
      return Array.from({ length: rule.count }, (_, index) => ({
        name: `${rule.family}-${index}`,
        family: rule.family,
        sets: rule.sets,
        rows: rows.filter((row) => split.fold(row) === index),
        texts,
      }));
    });
  }
}

// How a fold rule puts each row of its sets in a fold.
type Split = { fold(row: AnswerRow): number };

function splitBy(rule: FoldRule, rows: readonly AnswerRow[]): Split {
  switch (rule.split) {
    case 'none':
      return { fold: () => 0 };
    case 'topic':
      return new TopicSplit(rows, rule.count);
    case 'time':
      return new TimeSplit(rows, rule.count);
  }
}

// Folds by the rank of the ECB+ topic number, mod count.
class TopicSplit implements Split {
  // The ECB+ topic number of each row id, and the rank of each topic.
  readonly #topics = new Map<string, number>();
  readonly #ranks: Map<number, number>;
  readonly #count: number;

  constructor(rows: readonly AnswerRow[], count: number) {
    for (const row of rows) {
      const match = /^ecb-(\d+)_/u.exec(row.id);
      if (match === null) throw new Error(`${row.id} names no ECB+ topic.`);
      this.#topics.set(row.id, Number(match[1]));
    }
    this.#ranks = new Map(
      [...new Set(this.#topics.values())]
        .toSorted((a, b) => a - b)
        .map((topic, rank) => [topic, rank]),
    );
    this.#count = count;
  }

  fold(row: AnswerRow): number {
    return lookUp(this.#ranks, lookUp(this.#topics, row.id)) % this.#count;
  }
}

// Contiguous time folds of whole gold events. Each gold event goes to the
// fold of the reports before it, so a fold holds whole events and about
// rows / count reports.
class TimeSplit implements Split {
  readonly #folds = new Map<string, number>();

  constructor(rows: readonly AnswerRow[], count: number) {
    const first = new Map<string, string>();
    for (const row of rows) {
      if (row.publishedAt === null)
        throw new Error(`${row.id} has no date for a time fold.`);
      const seen = first.get(row.event);
      if (seen === undefined || row.publishedAt < seen)
        first.set(row.event, row.publishedAt);
    }
    const size = Map.groupBy(rows, (row) => row.event);
    let before = 0;
    for (const [event] of [...first].toSorted(
      ([a, firstOfA], [b, firstOfB]) =>
        firstOfA.localeCompare(firstOfB) || a.localeCompare(b),
    )) {
      this.#folds.set(
        event,
        Math.min(count - 1, Math.floor(before / (rows.length / count))),
      );
      before += lookUp(size, event).length;
    }
  }

  fold(row: AnswerRow): number {
    return lookUp(this.#folds, row.event);
  }
}
