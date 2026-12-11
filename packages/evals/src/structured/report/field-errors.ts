import {
  type Cell,
  type Comparer,
  type Primitive,
  type RunLog,
  type Section,
  Table,
  count,
} from '../../index.ts';
import type { Comparison } from '../comparison/comparison.ts';
import { Field } from '../comparison/field.ts';
import type { Item, Pair } from '../comparison/item-pairs.ts';
import type { LeafPair, ScoringCategory } from '../comparison/leaf-pair.ts';
import type { Path } from '../comparison/path.ts';
import type { Case } from '../scoring/case.ts';

// The five classes of a leaf and of an item of an array (structured ADR 0014):
// the scoring categories of MUC-5 (Chinchor 1993).
const classes = [
  'correct',
  'partial',
  'incorrect',
  'missed',
  'spurious',
] as const satisfies readonly ScoringCategory[];

const errorClasses = [
  'partial',
  'incorrect',
  'missed',
  'spurious',
] as const satisfies readonly ScoringCategory[];

type Row = {
  readonly label: string;
  readonly counts: Record<ScoringCategory, number>;
};

// How often each field of the answers of a run has each class, and how often
// each array has each class of item (structured ADR 0014). Each answer, of
// each epoch, is compared again with its case by the comparer of the eval,
// as the scorers compare it; a failed answer is null (ADR 0005), so each of
// its expected leaves and items is missed. A row is a field, such as
// $.offers[*].kind, or the items of an array, such as $.offers items, in the
// order the walks first reach them, the array before the fields of its items.
// The claim names the row with the most errors.
export class FieldErrors<C extends Case> implements Section {
  readonly id = 'field-errors';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    log: RunLog<unknown, C>,
    // The comparer of the eval's scorers, so that a leaf is classed as the
    // scores count it (structured ADR 0014, point 1).
    { comparer }: { readonly comparer: Comparer<C, Comparison> },
  ) {
    if (log.samples.length === 0)
      throw new RangeError('A FieldErrors section needs a sample to compare');
    const rows = new Map<string, Row>();
    const tally = (label: string, errorClass: ScoringCategory, times = 1) => {
      let row = rows.get(label);
      if (row === undefined) {
        row = {
          label,
          counts: {
            correct: 0,
            partial: 0,
            incorrect: 0,
            missed: 0,
            spurious: 0,
          },
        };
        rows.set(label, row);
      }
      row.counts[errorClass] += times;
    };
    for (const sample of log.samples) {
      const comparison = comparer.compare(sample.answer, sample.case);
      const leaves = comparison.leaves();
      const allItems = comparison.arrays();
      const arrays = new Map(allItems.map((items) => [items.field.id, items]));
      const counted = new Set<string>();
      const countArray = (field: Field) => {
        const items = arrays.get(field.id);
        if (items === undefined || counted.has(field.id)) return;
        counted.add(field.id);
        const label = `${field.toString()} items`;
        for (const pair of items.pairs)
          tally(label, FieldErrors.#itemClass(pair, leaves));
        tally(label, 'missed', items.unpairedExpected.length);
        tally(label, 'spurious', items.unpairedActual.length);
      };
      for (const pair of leaves) {
        const { field } = (pair.expected ?? pair.actual).path;
        for (const [index, step] of field.steps.entries())
          if (step === Field.item)
            countArray(new Field(field.steps.slice(0, index)));
        tally(field.toString(), pair.category);
      }
      for (const { field } of allItems) countArray(field);
    }
    const table = [...rows.values()];
    this.claim = FieldErrors.#claim(table);
    this.primitives = [
      new Table(
        ['field', ...classes],
        table.map(({ label, counts }) => [
          FieldErrors.#cell(label),
          ...classes.map((errorClass) =>
            FieldErrors.#cell(count(counts[errorClass])),
          ),
        ]),
      ),
    ];
  }

  // The class of a paired item by the classes of the leaves under it, on
  // either side: correct when each is correct (an item with no leaf too),
  // incorrect when none is, else partial.
  static #itemClass(pair: Pair, leaves: readonly LeafPair[]): ScoringCategory {
    const under = leaves.filter(
      (leaf) =>
        (leaf.expected !== undefined &&
          FieldErrors.#isUnder(leaf.expected.path, pair.expected)) ||
        (leaf.actual !== undefined &&
          FieldErrors.#isUnder(leaf.actual.path, pair.actual)),
    );
    const correct = under.filter((leaf) => leaf.category === 'correct').length;
    if (correct === under.length) return 'correct';
    return correct === 0 ? 'incorrect' : 'partial';
  }

  static #isUnder(path: Path, item: Item): boolean {
    return item.path.steps.every((step, index) => path.steps[index] === step);
  }

  static #claim(rows: readonly Row[]): string {
    const errors = ({ counts }: Row) =>
      errorClasses.reduce((sum, errorClass) => sum + counts[errorClass], 0);
    const worst = rows.reduce<Row | undefined>(
      (most, row) =>
        most === undefined || errors(row) > errors(most) ? row : most,
      undefined,
    );
    if (worst === undefined || errors(worst) === 0)
      return 'Every field of every answer is right';
    const total = classes.reduce(
      (sum, errorClass) => sum + worst.counts[errorClass],
      0,
    );
    const parts = errorClasses
      .filter((errorClass) => worst.counts[errorClass] > 0)
      .map((errorClass) => `${count(worst.counts[errorClass])} ${errorClass}`);
    return `${worst.label} is wrong most often: ${count(errors(worst))} of ${count(total)} (${parts.join(', ')})`;
  }

  static #cell(text: string): Cell {
    return { text, tone: 'neutral' };
  }
}
