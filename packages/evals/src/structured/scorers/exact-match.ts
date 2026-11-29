import { Gate } from '../../scorers/gate.ts';
import type { Comparison } from '../comparison/comparison.ts';
import { canonicalJson } from '../cpython/python-text.ts';

// 1 when the canonical JSON of the actual value (sorted keys, no spaces)
// equals that of the expected value, else 0. SOB puts no gate on it.
export class ExactMatch extends Gate<Comparison> {
  holds({ actual, case: testCase }: Comparison): boolean {
    return canonicalJson(actual) === canonicalJson(testCase.expected);
  }

  explain(): string {
    return 'the canonical JSON of the actual value is not that of the expected value';
  }
}
