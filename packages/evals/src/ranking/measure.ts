import type { Scorer } from '../scorers/scorer.ts';
import type { Ranking } from './ranking.ts';

/**
 * A scorer of ranked lists that owns its name, as an ir_measures measure
 * object does (`str(nDCG@10)` is `nDCG@10`), so a host lists measures and
 * never names them by hand (ranking ADR 0020). Each measure of `./ranking` prints
 * ir_measures 0.4.3's canonical name from its options, and its type is that
 * same string: `new HitRate({ k: 5, relevanceLevel: 2 }).name` is
 * `'Success(rel=2)@5'`. A host's own measure implements `Measure<'OffTopic@10'>`
 * with a name in the same grammar: an identifier, its params in parentheses,
 * then `@` and its cut-off, and no white space.
 */
export interface Measure<N extends string = string> extends Scorer<Ranking> {
  readonly name: N;
}

export type JoinedParams<Params extends readonly string[]> =
  Params extends readonly [
    infer Head extends string,
    ...infer Tail extends readonly string[],
  ]
    ? Tail extends readonly []
      ? Head
      : `${Head},${JoinedParams<Tail>}`
    : '';

// The options that the measures of ./ranking read: the cut-off, the
// relevance level and the judged-only flag. A measure reads some of them.
export type MeasureOptions = {
  readonly k?: number;
  readonly relevanceLevel?: number;
  readonly judgedOnly?: boolean;
};

// The options of a measure that reads a cut-off, a relevance level and
// judged_only, as P, R, RR, AP and Success do: every option of a name.
export type EveryOption = keyof MeasureOptions;
export const everyOption = [
  'k',
  'relevanceLevel',
  'judgedOnly',
] as const satisfies readonly EveryOption[];

// The value of each option that a measure reads, as its options give it:
// undefined when they leave it out, and either when it is optional.
export type ReadValues<O, Reads extends keyof MeasureOptions> = {
  readonly [Key in Reads]: Key extends keyof O ? O[Key] : undefined;
};

// rel, printed when it is not ir_measures' default 1; a level typed number
// may be either.
export type RelParam<L> = L extends number
  ? number extends L
    ? [] | [`rel=${number}`]
    : L extends 1
      ? []
      : [`rel=${L}`]
  : [];

// judged_only, printed when it is True, as Python prints it.
export type JudgedOnlyParam<J> = J extends true ? ['judged_only=True'] : [];

export type CutoffSuffix<K> = K extends number ? `@${K}` : '';

export type PrintedName<
  Base extends string,
  Params extends readonly string[],
  K,
> = `${Base}${Params extends readonly [] ? '' : `(${JoinedParams<Params>})`}${CutoffSuffix<K>}`;

export type OptionValue<
  F,
  Key extends keyof MeasureOptions,
> = Key extends keyof F ? F[Key] : undefined;

/**
 * The options `O` of a measure with no option that it does not read: an
 * option that the measure would not read, such as a relevance level of nDCG,
 * does not compile, also from a variable that a host shares between
 * measures, so no option is given that neither the score nor the name reads.
 */
export type OnlyOptions<O, Allowed> = O & {
  readonly [Key in Exclude<keyof O, keyof Allowed>]: never;
};

/**
 * The options of a measure that is made with none: each option that it reads
 * is left out, so its name has no part of it.
 */
export type NoOptions<Allowed> = { readonly [Key in keyof Allowed]?: never };

/**
 * The name that `irMeasuresName` prints, as a type, from the options `O` of
 * a measure and the options that it reads, `Reads`: `'nDCG@10'` for a k of
 * 10, `` `nDCG@${number}` `` for a k typed number, and the union of the
 * names that an optional or a wide option may give. An option that the
 * measure does not read is not in its name, whatever `O` holds.
 */
export type MeasureName<
  Base extends string,
  O,
  Reads extends keyof MeasureOptions,
> = PrintedName<
  Base,
  [
    ...RelParam<OptionValue<ReadValues<O, Reads>, 'relevanceLevel'>>,
    ...JudgedOnlyParam<OptionValue<ReadValues<O, Reads>, 'judgedOnly'>>,
  ],
  OptionValue<ReadValues<O, Reads>, 'k'>
>;

/**
 * The name of a measure as ir_measures 0.4.3 prints it (`Measure.__repr__`,
 * measures/base.py), from the options that the measure reads, `reads`, and
 * no other: its name, the params that differ from their defaults in
 * parentheses, then `@` and its cut-off. ir_measures prints the params in the
 * order that they were given, so `P(rel=2,judged_only=True)@10` and
 * `P(judged_only=True,rel=2)@10` are two names of one measure; this prints
 * them in the order of the measure's SUPPORTED_PARAMS, rel before
 * judged_only, so one measure has one name. The signature types the name
 * from the same options and reads; the body prints it as a string, which the
 * type test of each measure holds to the same text.
 */
export function irMeasuresName<
  Base extends string,
  O extends MeasureOptions,
  const Reads extends keyof MeasureOptions,
>(
  base: Base,
  options: O | undefined,
  reads: readonly Reads[],
): MeasureName<Base, O, Reads>;
export function irMeasuresName(
  base: string,
  options: MeasureOptions | undefined,
  reads: readonly (keyof MeasureOptions)[],
): string {
  const read = <Key extends keyof MeasureOptions>(key: Key) =>
    reads.includes(key) ? options?.[key] : undefined;
  const level = read('relevanceLevel') ?? 1;
  const params = [
    ...(level === 1 ? [] : [`rel=${level}`]),
    ...(read('judgedOnly') === true ? ['judged_only=True'] : []),
  ];
  const k = read('k');
  return `${base}${params.length === 0 ? '' : `(${params.join(',')})`}${k === undefined ? '' : `@${k}`}`;
}
