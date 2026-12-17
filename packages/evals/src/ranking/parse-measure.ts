import { AveragePrecision } from './average-precision.ts';
import { BinaryPreference } from './binary-preference.ts';
import { HitRate } from './hit-rate.ts';
import { InferredAveragePrecision } from './inferred-average-precision.ts';
import type { Measure } from './measure.ts';
import { NormalizedDcg } from './normalized-dcg.ts';
import { RankedPrecision } from './ranked-precision.ts';
import { RankedRecall } from './ranked-recall.ts';
import { ReciprocalRank } from './reciprocal-rank.ts';
import { Unjudged } from './unjudged.ts';

// The params of a name in parentheses: ir_measures' rel and judged_only.
type Param = 'rel' | 'judged_only';

type Params = {
  readonly relevanceLevel?: number;
  readonly judgedOnly?: boolean;
};

// How a base reads its cut-off, the number after @: a measure of the package
// that has no measure over the whole list needs one, and bpref and infAP
// take none.
type Base =
  | {
      readonly cutoff: 'required';
      readonly params: readonly Param[];
      readonly build: (k: number, params: Params) => Measure;
    }
  | {
      readonly cutoff: 'optional';
      readonly params: readonly Param[];
      readonly build: (k: number | undefined, params: Params) => Measure;
    }
  | {
      readonly cutoff: 'none';
      readonly params: readonly Param[];
      readonly build: (params: Params) => Measure;
    };

const ndcg: Base = {
  cutoff: 'required',
  params: ['judged_only'],
  build: (k, { judgedOnly }) =>
    new NormalizedDcg({
      k,
      ...(judgedOnly === undefined ? {} : { judgedOnly }),
    }),
};
const precision: Base = {
  cutoff: 'required',
  params: ['rel', 'judged_only'],
  build: (k, params) => new RankedPrecision({ k, ...params }),
};
const recall: Base = {
  cutoff: 'required',
  params: ['rel', 'judged_only'],
  build: (k, params) => new RankedRecall({ k, ...params }),
};
const reciprocalRank: Base = {
  cutoff: 'optional',
  params: ['rel', 'judged_only'],
  build: (k, params) =>
    new ReciprocalRank({ ...(k === undefined ? {} : { k }), ...params }),
};
const averagePrecision: Base = {
  cutoff: 'optional',
  params: ['rel', 'judged_only'],
  build: (k, params) =>
    new AveragePrecision({ ...(k === undefined ? {} : { k }), ...params }),
};
const bpref: Base = {
  cutoff: 'none',
  params: ['rel'],
  build: ({ relevanceLevel }) =>
    new BinaryPreference(
      relevanceLevel === undefined ? {} : { relevanceLevel },
    ),
};

// Each name of ir_measures 0.4.3's registry for a measure of the package,
// its aliases too (MRR, MAP, NDCG, Precision, Recall, BPref), and Unjudged,
// the package's own name (ranking ADR 0020, rule 5).
const BASES: ReadonlyMap<string, Base> = new Map<string, Base>([
  ['nDCG', ndcg],
  ['NDCG', ndcg],
  ['P', precision],
  ['Precision', precision],
  ['R', recall],
  ['Recall', recall],
  ['RR', reciprocalRank],
  ['MRR', reciprocalRank],
  ['AP', averagePrecision],
  ['MAP', averagePrecision],
  [
    'Success',
    {
      cutoff: 'required',
      params: ['rel', 'judged_only'],
      build: (k, params) => new HitRate({ k, ...params }),
    },
  ],
  ['Bpref', bpref],
  ['BPref', bpref],
  [
    'infAP',
    {
      cutoff: 'none',
      params: ['rel'],
      build: ({ relevanceLevel }) =>
        new InferredAveragePrecision(
          relevanceLevel === undefined ? {} : { relevanceLevel },
        ),
    },
  ],
  [
    'Unjudged',
    {
      cutoff: 'required',
      params: [],
      build: (k) => new Unjudged({ k }),
    },
  ],
]);

// ir_measures' grammar of a name, as Measure.__repr__ prints it: a base, its
// params in parentheses, then @ and the cut-off, with no white space.
const NAME = /^(?<base>[A-Za-z_]\w*)(?:\((?<params>[^()]*)\))?(?:@(?<k>.*))?$/;
// A whole number as a Python literal: no sign, which parse_measure refuses,
// and no leading zero, which Python's parser refuses.
const WHOLE_NUMBER = /^(?:0|[1-9][0-9]*)$/;

/**
 * The measure of `./ranking` that an ir_measures name names, as ir_measures
 * 0.4.3's `parse_measure` reads it: a base, its params in parentheses, then
 * `@` and its cut-off (ranking ADR 0025). An alias names the same measure,
 * whose `name` is the canonical one: `parseMeasure('MRR@10').name` is
 * `'RR@10'`. The params are `rel` and `judged_only`, in either order and at
 * their defaults too. A name that no measure of the package has is a
 * RangeError that names it: an unknown base, a param that the base does not
 * read, a param given twice, a value that is not a whole number or `True` or
 * `False`, a cut-off that the base needs and the name lacks or that the base
 * does not take, and each option that the measure itself refuses.
 */
export function parseMeasure(name: string): Measure {
  const parts = NAME.exec(name)?.groups;
  const base = parts?.base === undefined ? undefined : BASES.get(parts.base);
  if (parts === undefined || base === undefined)
    throw new RangeError(
      `${JSON.stringify(name)} is not the name of a measure: write a base of ${[...BASES.keys()].join(', ')}, its params in parentheses, then @ and its cut-off, as nDCG@10 or P(rel=2)@5`,
    );
  const params = parsedParams(name, base, parts.params);
  const k = parts.k === undefined ? undefined : wholeNumber(name, '@', parts.k);
  try {
    switch (base.cutoff) {
      case 'required':
        if (k === undefined)
          throw new RangeError(
            `${parts.base} needs a cut-off, as ${parts.base}@10`,
          );
        return base.build(k, params);
      case 'optional':
        return base.build(k, params);
      case 'none':
        if (k !== undefined)
          throw new RangeError(`${parts.base} takes no cut-off`);
        return base.build(params);
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new RangeError(`${name}: ${error.message}`, { cause: error });
  }
}

function parsedParams(
  name: string,
  base: Base,
  text: string | undefined,
): Params {
  let params: Params = {};
  const given = new Set<string>();
  for (const param of text === undefined ? [] : text.split(',')) {
    const at = param.indexOf('=');
    const key = param.slice(0, at);
    const value = param.slice(at + 1);
    if (at === -1 || !base.params.some((each) => each === key))
      throw new RangeError(
        `${name}: ${JSON.stringify(param)} is not a param of its base, which takes ${base.params.length === 0 ? 'none' : base.params.map((each) => `${each}=…`).join(' and ')}`,
      );
    if (given.has(key))
      throw new RangeError(`${name} gives the param ${key} twice`);
    given.add(key);
    if (key === 'rel')
      params = { ...params, relevanceLevel: wholeNumber(name, key, value) };
    else if (value === 'True' || value === 'False')
      params = { ...params, judgedOnly: value === 'True' };
    else
      throw new RangeError(
        `${name}: judged_only is True or False, not ${JSON.stringify(value)}`,
      );
  }
  return params;
}

function wholeNumber(name: string, of: string, value: string): number {
  if (!WHOLE_NUMBER.test(value))
    throw new RangeError(
      `${name}: ${of} takes a whole number, not ${JSON.stringify(value)}`,
    );
  return Number(value);
}
