import type { JsonData } from '@zukhruf/python';

import type { Path } from './path.ts';

// The value of a leaf: JSON data that is not a list or a dict.
export type LeafValue = Exclude<JsonData, JsonData[] | Map<string, JsonData>>;

// A value that is not an object or an array, at its path in one value.
export type Leaf = { readonly path: Path; readonly value: LeafValue };

// The scoring categories of MUC-5 (Chinchor 1993, ACL M93-1007): correct,
// partial (a near match), incorrect, missing and spurious, here missed for
// missing, as the reports of the package name it.
export type ScoringCategory =
  'correct' | 'partial' | 'incorrect' | 'missed' | 'spurious';

// The scoring categories of a leaf pair with both sides.
export type PairedCategory = Extract<
  ScoringCategory,
  'correct' | 'partial' | 'incorrect'
>;

// One expected leaf and the actual leaf at the same field, or one leaf with no
// other side, with its scoring category (structured ADR 0017). Each side keeps
// its own path, so an actual item that an alignment pairs with an expected
// item at another position keeps its actual position.
export type LeafPair =
  | {
      readonly category: PairedCategory;
      readonly expected: Leaf;
      readonly actual: Leaf;
    }
  | {
      readonly category: 'missed';
      readonly expected: Leaf;
      readonly actual?: undefined;
    }
  | {
      readonly category: 'spurious';
      readonly expected?: undefined;
      readonly actual: Leaf;
    };

// A leaf pair with both sides.
export type PairedLeaves = Extract<
  LeafPair,
  { readonly category: PairedCategory }
>;
