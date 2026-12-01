import assert from 'node:assert/strict';
import { test } from 'node:test';

import { F1, Precision, Recall, ScorerSet } from '../../index.ts';
import {
  PartialCreditMatches,
  TreeWalk,
  ValueMatches,
  ValueVarsCase,
} from '../index.ts';

// MUC-5 (Chinchor 1993): POS = COR + PAR + INC + MIS, ACT = COR + PAR + INC +
// SPU, REC = (COR + 0.5 PAR) / POS, PRE = (COR + 0.5 PAR) / ACT, and F = 2 ·
// PRE · REC / (PRE + REC).
test('PartialCreditMatches gives the recall, precision and F of MUC-5, a partial leaf as half a hit: 1 correct, 1 partial, 1 incorrect, 1 missed and 2 spurious leaves give REC 1.5/4, PRE 1.5/5 and F 3/9, where ValueMatches gives no credit to the partial leaf', () => {
  const scorer = new ScorerSet(
    {
      recall: new Recall(new PartialCreditMatches()),
      precision: new Precision(new PartialCreditMatches()),
      f1: new F1(new PartialCreditMatches()),
      valueRecall: new Recall(new ValueMatches()),
      valuePrecision: new Precision(new ValueMatches()),
    },
    { comparer: new TreeWalk() },
  );
  const testCase = new ValueVarsCase().from({
    expected: { id: 7, name: 'Acme Corp', size: 5000, gone: 'x' },
  });

  const { ratios } = scorer.score(
    { id: 7, name: 'ACME, Inc.', size: 2500, extra: 'y', more: 'z' },
    testCase,
  );

  const parts = (name: string) => {
    const ratio = ratios.get(name);
    return [ratio?.part, ratio?.whole, ratio?.value];
  };
  // COR 1 (id), PAR 1 (name shares the word acme), INC 1 (size), MIS 1
  // (gone), SPU 2 (extra, more): POS 4, ACT 5.
  assert.deepEqual(parts('recall'), [1.5, 4, 0.375]);
  assert.deepEqual(parts('precision'), [1.5, 5, 0.3]);
  assert.deepEqual(parts('f1'), [3, 9, 1 / 3]);
  assert.deepEqual(parts('valueRecall'), [1, 4, 0.25]);
  assert.deepEqual(parts('valuePrecision'), [1, 5, 0.2]);
});
