import type { JsonData } from '@zukhruf/python';

import type { JsonSchema, Validation } from '../schema/json-schema.ts';
import type { Case } from '../scoring/case.ts';
import type { Field } from './field.ts';
import type { ItemPairs } from './item-pairs.ts';
import type { LeafPair } from './leaf-pair.ts';
import type { Path } from './path.ts';

// What a comparison holds of the whole actual value, also when it holds the
// leaf pairs of one field only.
type Whole = {
  readonly actual: JsonData;
  readonly actualPaths: readonly Path[];
  validation?: Validation;
};

// The result of the walk for one actual value and its case: the leaf pairs,
// the item pairs of each array, and if the actual value is parsed. The
// scorers share it, so each fact is computed once.
export class Comparison {
  readonly case: Case;
  // parse_candidate of SOB's evaluate.py: only an object or an array counts
  // as parsed.
  readonly parsed: boolean;
  // The actual value when it is parsed, else null (the candidate of
  // evaluate.py).
  readonly actual: JsonData;
  #whole: Whole;
  readonly #leaves: readonly LeafPair[];
  readonly #arrays: readonly ItemPairs[];

  constructor(
    testCase: Case,
    actual: JsonData,
    leaves: readonly LeafPair[],
    actualPaths: readonly Path[],
    arrays: readonly ItemPairs[],
  ) {
    this.case = testCase;
    this.parsed = actual instanceof Map || Array.isArray(actual);
    this.actual = this.parsed ? actual : null;
    this.#whole = { actual, actualPaths };
    this.#leaves = leaves;
    this.#arrays = arrays;
  }

  // The leaf pairs: the expected leaves in the order of the expected value,
  // as evaluate.py reads them.
  leaves(): readonly LeafPair[] {
    return this.#leaves;
  }

  // The item pairs of each array that the walk reached, on either side.
  arrays(): readonly ItemPairs[] {
    return this.#arrays;
  }

  // The fields of the leaf pairs and of the item pairs, each once, in the
  // order the walk reached them.
  fields(): readonly Field[] {
    const fields = new Map<string, Field>();
    for (const pair of this.#leaves) {
      const field = (pair.expected ?? pair.actual).path.field;
      if (!fields.has(field.id)) fields.set(field.id, field);
    }
    for (const { field } of this.#arrays)
      if (!fields.has(field.id)) fields.set(field.id, field);
    return [...fields.values()];
  }

  // The comparison of one field: its leaf pairs and its item pairs. The
  // facts of the whole actual value stay, so a gate such as SchemaCompliance
  // still reads the whole record.
  only(field: Field): Comparison {
    const comparison = new Comparison(
      this.case,
      this.#whole.actual,
      this.#leaves.filter(
        (pair) => (pair.expected ?? pair.actual).path.field.id === field.id,
      ),
      this.#whole.actualPaths,
      this.#arrays.filter((items) => items.field.id === field.id),
    );
    comparison.#whole = this.#whole;
    return comparison;
  }

  // The field of each value of the actual value under its root, of objects
  // and arrays too.
  actualFields(): readonly Field[] {
    return this.#whole.actualPaths.map((path) => path.field);
  }

  // The JSON Schema of the case. A scorer that reads it throws for a case
  // without one.
  get schema(): JsonSchema {
    const { schema } = this.case;
    if (schema === undefined)
      throw new Error(
        'The case has no JSON Schema: give its case reader one, for the scorers that read the schema',
      );
    return schema;
  }

  // schema_compliance of evaluate.py: parsed, a valid schema, and the actual
  // value agrees with it.
  get compliant(): boolean {
    return this.parsed && this.schema.valid && this.validation.valid;
  }

  // What the validator says about the actual value; the schema must be
  // valid.
  get validation(): Validation {
    this.#whole.validation ??= this.schema.validate(this.#whole.actual);
    return this.#whole.validation;
  }
}
