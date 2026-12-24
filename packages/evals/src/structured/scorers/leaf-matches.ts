import { Counts } from '../../aggregation/counts.ts';
import type { Matches } from '../../scorers/matches.ts';
import type { Comparison } from '../comparison/comparison.ts';
import type { PairedLeaves } from '../comparison/leaf-pair.ts';

// The counts of the leaf pairs of one comparison: the actual leaves, the
// expected leaves, and the hits, the credit of each pair with both sides. A
// subclass says only what credit a pair gets (Template Method).
export abstract class LeafMatches implements Matches<Comparison> {
  protected abstract credit(pair: PairedLeaves): number;

  counts(comparison: Comparison): Counts {
    let hits = 0;
    let actual = 0;
    let expected = 0;
    for (const pair of comparison.leaves()) {
      if (pair.actual !== undefined) actual++;
      if (pair.expected === undefined) continue;
      expected++;
      if (pair.actual !== undefined) hits += this.credit(pair);
    }
    return new Counts({ hits, actual, expected });
  }
}
