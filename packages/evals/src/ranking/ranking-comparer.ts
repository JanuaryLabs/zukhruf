import { compareStrings } from '@zukhruf/python';

import type { Comparer } from '../scoring/comparer.ts';
import type { QrelsCase } from './qrels-case.ts';
import { Ranking } from './ranking.ts';

type Scored = { readonly id: string; readonly score: number };

// Reads the ranked list of an answer and gives its Ranking against the qrels
// of the case (Strategy). An answer is a list of ids, whose order is the
// rank, or a list of scored ids ({ id, score }), which trec_eval's order
// ranks: the score as a C float (Math.fround) from the highest, then the
// greater id by code points (form_res_rels.c). JSON text of either is read
// as it.
export class RankingComparer implements Comparer<QrelsCase, Ranking> {
  compare(actual: unknown, testCase: QrelsCase): Ranking {
    return new Ranking(RankingComparer.#ids(actual), testCase.expected);
  }

  static #ids(actual: unknown): readonly string[] {
    const value =
      typeof actual === 'string' ? RankingComparer.#parse(actual) : actual;
    if (Array.isArray(value)) {
      if (value.every((id) => typeof id === 'string')) return value;
      if (value.every(isScored))
        return value
          .map(({ id, score }) => ({ id, score: Math.fround(score) }))
          .sort(
            (left, right) =>
              right.score - left.score || compareStrings(right.id, left.id),
          )
          .map(({ id }) => id);
    }
    throw new TypeError(
      `An actual answer is a list of ids or of { id, score }, or its JSON text, not ${JSON.stringify(actual)}`,
    );
  }

  static #parse(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  }
}

function isScored(value: unknown): value is Scored {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'score' in value &&
    typeof value.score === 'number' &&
    Number.isFinite(value.score)
  );
}
