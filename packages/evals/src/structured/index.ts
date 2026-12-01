export type { Agreement, Alignment, Pairs } from './comparison/alignment.ts';
export { ByBestMatch } from './comparison/alignments/by-best-match.ts';
export { ByPosition } from './comparison/alignments/by-position.ts';
export type { Comparator } from './comparison/comparator.ts';
export { JsonEquality } from './comparison/comparators/json-equality.ts';
export { PythonEquality } from './comparison/comparators/python-equality.ts';
export { NormalizedText } from './comparison/comparators/normalized-text.ts';
export { NumberWithin } from './comparison/comparators/number-within.ts';
export { TokenOverlapAtLeast } from './comparison/comparators/token-overlap-at-least.ts';
export { SharesAWord } from './comparison/comparators/shares-a-word.ts';
export type { Match } from './comparison/match.ts';
export {
  ComparisonSpec,
  type ComparisonSpecOptions,
} from './comparison/comparison-spec.ts';
export { JsonValue } from './comparison/json-value.ts';
export type { Comparison } from './comparison/comparison.ts';
export type {
  Leaf,
  LeafPair,
  LeafValue,
  PairedCategory,
  ScoringCategory,
} from './comparison/leaf-pair.ts';
export type { Item, ItemPairs, Pair } from './comparison/item-pairs.ts';
export type { Field, FieldStep } from './comparison/field.ts';
export type { Path, Step } from './comparison/path.ts';
export { TreeWalk } from './comparison/tree-walk.ts';
export { ExactMatch } from './scorers/exact-match.ts';
export { PathMatches } from './scorers/path-matches.ts';
export { ValueMatches } from './scorers/value-matches.ts';
export { PartialCreditMatches } from './scorers/partial-credit-matches.ts';
export { ItemMatches } from './scorers/item-matches.ts';
export { AllMatched } from './scorers/all-matched.ts';
export { TokenF1 } from './scorers/token-f1.ts';
export { TypePrecision } from './scorers/type-precision.ts';
export { ParseSuccess } from './scorers/parse-success.ts';
export { RequiredKeyRecall } from './scorers/required-key-recall.ts';
export { SchemaCompliance } from './scorers/schema-compliance.ts';
export { ValidSchema } from './scorers/valid-schema.ts';
export { Case } from './scoring/case.ts';
export { ValueVarsCase } from './scoring/value-vars-case.ts';
export { TextVarsCase } from './scoring/text-vars-case.ts';
export { PerField } from './scoring/per-field.ts';
export { FieldDiff } from './report/field-diff.ts';
export { FieldErrors } from './report/field-errors.ts';
export {
  type Draft,
  JsonSchema,
  type Validation,
} from './schema/json-schema.ts';
export type { SchemaTypeWalk } from './schema/schema-type-walk.ts';
