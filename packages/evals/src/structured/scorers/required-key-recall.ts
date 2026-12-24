import { type JsonData, dumpsJson } from '@zukhruf/python';

import { Ratio } from '../../aggregation/ratio.ts';
import type { Scorer } from '../../scorers/scorer.ts';
import type { Comparison } from '../comparison/comparison.ts';
import { Field } from '../comparison/field.ts';
import { dictGet } from '../comparison/json-value.ts';

// An entry of the `required` of an object schema, and the field of the object.
type RequiredEntry = { readonly object: Field; readonly key: JsonData };

// The required paths of the schema that the actual value has, over the
// required paths (compute_required_key_recall). A schema that requires none
// gives a ratio with the whole 0 (evaluate.py gives 1). It has no gate: evaluate.py scores it only for a
// parsed value and a valid schema (evaluate.py:296-300), and its caller
// composes that with Penalized.
//
// evaluate.py requires the keys of an item of an array also where the actual
// value has no item, so an empty array, which the schema allows, lacks them:
// a right answer to a case that expects no item scores below a wrong one that
// states an item. With actualItemsOnly the keys of an item are required only
// under an array where the actual value has an item, as the `items` of a JSON
// Schema asks nothing of an array with no item.
//
// A required entry that is not a string, which no draft allows, names no key,
// so it is a required path that every value lacks: evaluate.py gives a schema
// with one a recall of 0.0 and scores no path of it.
export class RequiredKeyRecall implements Scorer<Comparison> {
  readonly higherIsBetter = true;
  readonly #actualItemsOnly: boolean;

  constructor({
    actualItemsOnly = false,
  }: { readonly actualItemsOnly?: boolean } = {}) {
    this.#actualItemsOnly = actualItemsOnly;
  }

  score(comparison: Comparison): Ratio {
    const actual = new Set(comparison.actualFields().map((field) => field.id));
    const required = new Set(
      RequiredKeyRecall.#requiredEntries(comparison.schema.value, new Field([]))
        .filter(
          ({ object }) =>
            !this.#actualItemsOnly ||
            RequiredKeyRecall.#items(object).every((item) =>
              actual.has(item.id),
            ),
        )
        .map(idOf),
    );
    return new Ratio(required.intersection(actual).size, required.size);
  }

  // The items that a field lies under: offers[*] and offers[*].tiers[*] for
  // offers[*].tiers[*].name.
  static #items(field: Field): Field[] {
    return field.steps.flatMap((step, at) =>
      step === Field.item ? [new Field(field.steps.slice(0, at + 1))] : [],
    );
  }

  // required_paths of evaluate.py: the required keys of each object schema,
  // through `properties` and `items` only: evaluate.py writes an item as [], at
  // any position.
  static #requiredEntries(schema: JsonData, field: Field): RequiredEntry[] {
    if (!(schema instanceof Map)) return [];
    const type = schema.get('type');
    const results: RequiredEntry[] = [];
    if (type === 'object') {
      const properties = dictGet(schema, 'properties', new Map());
      for (const key of RequiredKeyRecall.#iterate(
        dictGet(schema, 'required', []),
      )) {
        results.push({ object: field, key });
        if (typeof key === 'string' && properties instanceof Map)
          results.push(
            ...RequiredKeyRecall.#requiredEntries(
              dictGet(properties, key, new Map()),
              field.child(key),
            ),
          );
      }
    } else if (type === 'array') {
      results.push(
        ...RequiredKeyRecall.#requiredEntries(
          dictGet(schema, 'items', new Map()),
          field.child(Field.item),
        ),
      );
    }
    return results;
  }

  // A Python for loop over a list, the keys of a dict, or the code points of a
  // str.
  static #iterate(value: JsonData): readonly JsonData[] {
    if (Array.isArray(value)) return value;
    if (value instanceof Map) return [...value.keys()];
    if (typeof value === 'string') return Array.from(value);
    return [];
  }
}

// The identity of the required path of an entry. The id of a field is one JSON
// text, so no field has the id of an entry that is not a string.
function idOf({ object, key }: RequiredEntry): string {
  return typeof key === 'string'
    ? object.child(key).id
    : `${object.id} ${dumpsJson(key)}`;
}
