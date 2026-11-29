import { munkres } from 'munkres';

import type { JsonData } from '@zukhruf/python';

import type { Agreement, Alignment, Pairs } from '../alignment.ts';
import type { Match } from '../match.ts';

// A set array: of all pairings, the one with the most agreeing leaves (the
// Hungarian algorithm, ADR 0002). A pair that the match forbids is no pair.
// Without a match, a pair that agrees on nothing is no pair; with a match,
// the match alone makes a pair.
export class ByBestMatch implements Alignment {
  readonly #match: Match | undefined;

  constructor(match?: Match) {
    this.#match = match;
  }

  pairs(
    actual: readonly JsonData[],
    expected: readonly JsonData[],
    agreement: Agreement,
  ): Pairs {
    if (actual.length === 0 || expected.length === 0) return [];
    const weights = actual.map((actualItem) =>
      expected.map((expectedItem) =>
        this.#weight(actualItem, expectedItem, agreement),
      ),
    );
    return munkres(
      weights.map((row) => row.map((weight) => -weight)),
      { finite: true },
    ).filter(([row, column]) => (weights[row]?.[column] ?? 0) > 0);
  }

  #weight(actual: JsonData, expected: JsonData, agreement: Agreement) {
    if (this.#match === undefined) return agreement.count(actual, expected);
    return this.#match.canPair(actual, expected)
      ? agreement.count(actual, expected) + 1
      : 0;
  }
}
