import type { PairedLeaves } from '../comparison/leaf-pair.ts';
import { LeafMatches } from './leaf-matches.ts';

// A hit is a leaf pair whose two values agree, as the comparator of its field
// in the spec of the walk says: a correct pair.
export class ValueMatches extends LeafMatches {
  protected credit(pair: PairedLeaves): number {
    return pair.category === 'correct' ? 1 : 0;
  }
}
