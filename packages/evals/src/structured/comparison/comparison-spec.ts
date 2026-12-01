import type { Alignment } from './alignment.ts';
import { ByPosition } from './alignments/by-position.ts';
import type { Comparator } from './comparator.ts';
import { JsonEquality } from './comparators/json-equality.ts';
import { SharesAWord } from './comparators/shares-a-word.ts';
import type { Field } from './field.ts';
import { JsonPathQuery } from './json-path-query.ts';

export type ComparisonSpecOptions = {
  // The alignment of each array, by its field, such as `$.offers`. An array
  // that the spec does not name pairs by position.
  readonly arrays?: Readonly<Record<string, Alignment>>;
  // The comparator of every leaf that `fields` does not name.
  readonly comparator?: Comparator;
  // The comparator of one field, such as `$.offers[*].value.amount`.
  readonly fields?: Readonly<Record<string, Comparator>>;
  // The nearness of every leaf that `nearFields` does not name: a pair whose
  // comparator disagrees is partial when it agrees, else incorrect (MUC-5's
  // near match, structured ADR 0017). By default the two sides share a word.
  readonly near?: Comparator;
  // The nearness of one field, keyed as `fields`.
  readonly nearFields?: Readonly<Record<string, Comparator>>;
  // The fields that the walk does not compare, each with all its children.
  readonly exclude?: readonly string[];
  // With nullIsMissing, a null is no value, as an absent key is none: the walk
  // gives it no leaf, so the alignment of each array, every scorer and every
  // report read null alike. Without it a null is a value, as JSON reads it and
  // SOB's evaluate.py compares None == None.
  readonly nullIsMissing?: boolean;
};

// The rules to compare two values of one kind. A key is a field written as a
// JSONPath query (RFC 9535) of name selectors and the wildcard selector, such
// as `$.offers[*].value.amount` or `$['a.b']`; `$` is the root. A key that is
// not such a query throws a SyntaxError when the spec is built.
export class ComparisonSpec {
  static readonly #byPosition = new ByPosition();

  readonly #comparator: Comparator;
  readonly #arrays: ReadonlyMap<string, Alignment>;
  readonly #fields: ReadonlyMap<string, Comparator>;
  readonly #near: Comparator;
  readonly #nearFields: ReadonlyMap<string, Comparator>;
  readonly #exclude: ReadonlySet<string>;
  readonly nullIsMissing: boolean;

  constructor(options: ComparisonSpecOptions = {}) {
    this.#comparator = options.comparator ?? new JsonEquality();
    this.#arrays = ComparisonSpec.#byField(options.arrays ?? {});
    this.#fields = ComparisonSpec.#byField(options.fields ?? {});
    this.#near = options.near ?? new SharesAWord();
    this.#nearFields = ComparisonSpec.#byField(options.nearFields ?? {});
    this.#exclude = new Set(
      (options.exclude ?? []).map((key) => new JsonPathQuery(key).field.id),
    );
    this.nullIsMissing = options.nullIsMissing ?? false;
  }

  alignmentOf(field: Field): Alignment {
    return this.#arrays.get(field.id) ?? ComparisonSpec.#byPosition;
  }

  comparatorOf(field: Field): Comparator {
    return this.#fields.get(field.id) ?? this.#comparator;
  }

  nearOf(field: Field): Comparator {
    return this.#nearFields.get(field.id) ?? this.#near;
  }

  excludes(field: Field): boolean {
    return this.#exclude.has(field.id);
  }

  static #byField<T>(entries: Readonly<Record<string, T>>): Map<string, T> {
    return new Map(
      Object.entries(entries).map(([key, value]) => [
        new JsonPathQuery(key).field.id,
        value,
      ]),
    );
  }
}
