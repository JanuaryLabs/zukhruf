import type { PairedCategory, PairedLeaves } from '../comparison/leaf-pair.ts';
import { LeafMatches } from './leaf-matches.ts';

// A correct leaf pair is a hit and a partial pair is half of one, as MUC-5
// counts them (Chinchor 1993): with Recall it gives REC = (COR + 0.5 PAR) /
// POS, with Precision PRE = (COR + 0.5 PAR) / ACT, where POS is the expected
// leaves and ACT the actual leaves (structured ADR 0017).
export class PartialCreditMatches extends LeafMatches {
  static readonly #credits = {
    correct: 1,
    partial: 0.5,
    incorrect: 0,
  } as const satisfies Record<PairedCategory, number>;

  protected credit(pair: PairedLeaves): number {
    return PartialCreditMatches.#credits[pair.category];
  }
}
