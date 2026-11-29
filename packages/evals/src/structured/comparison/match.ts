import type { JsonData } from '@zukhruf/python';

// Says if an actual item and an expected item of a set array can be a pair,
// such as two offers whose quotes are the same sentence.
export interface Match {
  canPair(actual: JsonData, expected: JsonData): boolean;
}
