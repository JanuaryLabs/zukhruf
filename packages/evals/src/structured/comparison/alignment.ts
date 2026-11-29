import type { JsonData } from '@zukhruf/python';

// [actual index, expected index] for each pair.
export type Pairs = readonly (readonly [actual: number, expected: number])[];

// How many leaves of an actual item and an expected item agree. The walk gives
// it, so an alignment can prefer the pairing that agrees most.
export interface Agreement {
  count(actual: JsonData, expected: JsonData): number;
}

// Pairs the items of one array (Strategy).
export interface Alignment {
  pairs(
    actual: readonly JsonData[],
    expected: readonly JsonData[],
    agreement: Agreement,
  ): Pairs;
}
