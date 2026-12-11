import { Ratio } from '../../aggregation/ratio.ts';
import type { Scorer } from '../../scorers/scorer.ts';
import type { Comparison } from '../comparison/comparison.ts';

// The actual leaves whose type the schema allows at their path, by the rules
// of the draft of the schema, over the actual leaves. A record that the schema
// accepts gives 1, so the value grades a record that the schema refuses. It
// has no gate: evaluate.py shows it only for a record that agrees with its
// schema (evaluate.py:291-295, 302-309), which makes it equal to
// SchemaCompliance, and its caller composes that with Penalized (ADR 0008).
export class TypePrecision implements Scorer<Comparison> {
  readonly higherIsBetter = true;

  score(comparison: Comparison): Ratio {
    const { schema } = comparison;
    let allowed = 0;
    let actual = 0;
    for (const pair of comparison.leaves()) {
      if (pair.actual === undefined) continue;
      actual++;
      if (schema.types.allows(pair.actual.path, pair.actual.value)) allowed++;
    }
    return new Ratio(allowed, actual);
  }
}
