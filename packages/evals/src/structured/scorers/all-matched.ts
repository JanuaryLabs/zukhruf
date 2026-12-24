import { Gate } from '../../scorers/gate.ts';
import type { Comparison } from '../comparison/comparison.ts';
import type { Leaf } from '../comparison/leaf-pair.ts';
import { canonicalJson } from '../cpython/python-text.ts';

// 1 when every leaf pair of the comparison agrees and every item of every
// array has a pair, else 0. Its explanation names each array whose items do
// not all have a pair, and each leaf that does not agree.
export class AllMatched extends Gate<Comparison> {
  holds(comparison: Comparison): boolean {
    return this.#differences(comparison).length === 0;
  }

  explain(comparison: Comparison): string {
    return this.#differences(comparison).join('; ');
  }

  #differences(comparison: Comparison): string[] {
    return [
      ...comparison
        .arrays()
        .filter(
          (items) =>
            items.paired !== items.expected || items.paired !== items.actual,
        )
        .map(
          (items) =>
            `${String(items.field)}: ${items.paired} pairs of ${items.expected} expected and ${items.actual} actual items`,
        ),
      ...comparison
        .leaves()
        .filter((pair) => pair.category !== 'correct')
        .map(
          (pair) =>
            `${String((pair.expected ?? pair.actual).path)}: expected ${AllMatched.#shown(pair.expected)}, actual ${AllMatched.#shown(pair.actual)}`,
        ),
    ];
  }

  static #shown(leaf: Leaf | undefined): string {
    return leaf === undefined ? 'nothing' : canonicalJson(leaf.value);
  }
}
