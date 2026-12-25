import type { Passage } from './passage.ts';

/** The fields of a stored passage that a filter or a collapse can name. */
export type StoredField = 'source' | 'seq' | 'start' | 'end';

/**
 * The fields that a filter can name on a passage type, with their value
 * types: the stored fields that `P` has, and `metadata.<key>` of its metadata
 * (ADR 0015). The default metadata gives any `metadata.<column>` with any
 * value.
 */
export type FilterFields<P extends Passage> = {
  readonly [F in keyof P & StoredField]: P[F];
} & {
  readonly [
    K in keyof P['metadata'] & string as `metadata.${K}`
  ]: P['metadata'][K];
};

/**
 * A condition of a `Filter` on one of `Fields`, with the value types of
 * that field. Where some keys are known and the others are of a type
 * parameter, TypeScript takes for the mapped type only what suits every key at
 * once, a `field` of `never`. So the null of each metadata field is a member of
 * its own, the only value that a composition generic over its passage type can
 * give one. TypeScript needs the member for `source` beside it: with none of a
 * known field it finds no comparison for a generic `P` (ADR 0033).
 */
export type FilterComparison<P extends Passage, Fields = FilterFields<P>> =
  | {
      readonly field: 'source';
      readonly operator: '==' | '!=' | '>' | '>=' | '<' | '<=';
      readonly value: null;
    }
  | {
      [K in keyof P['metadata'] & string]: {
        readonly field: `metadata.${K}`;
        readonly operator: '==' | '!=' | '>' | '>=' | '<' | '<=';
        readonly value: null;
      };
    }[keyof P['metadata'] & string]
  | {
      [F in keyof Fields]:
        | {
            readonly field: F;
            readonly operator: '==' | '!=' | '>' | '>=' | '<' | '<=';
            readonly value: Fields[F] | null;
          }
        | {
            readonly field: F;
            readonly operator: 'in' | 'not in';
            readonly value: readonly Fields[F][];
          };
    }[keyof Fields];

/**
 * A condition on passage fields and metadata columns, in the shape of
 * Haystack's filters (ADR 0009), with the fields and values of the passage
 * type (ADR 0015). An engine retriever runs it as SQL `WHERE`.
 */
export type Filter<P extends Passage = Passage> =
  | {
      readonly operator: 'AND' | 'OR' | 'NOT';
      readonly conditions: readonly Filter<P>[];
    }
  | FilterComparison<P, Pick<P, keyof P & StoredField>>
  | FilterComparison<P>;
