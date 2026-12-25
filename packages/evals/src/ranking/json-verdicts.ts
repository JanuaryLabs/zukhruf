import { DifferenceInterval, quantileMethodNames } from '@zukhruf/statistics';

import { isJsonObject } from '../json/is-json-object.ts';
import { parseJson } from '../json/parse-json.ts';
import { RefusedDataError } from '../refused-data-error.ts';
import type { PairVerdict } from '../scoring/all-pairs-verdicts.ts';
import type {
  AdjustedVerdict,
  ChangeVerdicts,
  UntestedScore,
} from '../scoring/many-to-one-verdicts.ts';
import type {
  EffectSize,
  TestedVerdict,
  UntestedVerdict,
} from '../scoring/paired-comparison.ts';
import type {
  HalfLineInterval,
  TwoSidedInterval,
} from '../scoring/simultaneous-interval.ts';
import type {
  AllPairsDesign,
  AllPairsResult,
  ComparisonResult,
  ComparisonTest,
  Coverage,
  ManyToOneDesign,
  ManyToOneResult,
  MarginalInterval,
} from './comparison-result.ts';
import { ComparisonDesign } from './designs.ts';

type Decided = TestedVerdict['result'];

/**
 * The verdicts of a comparison as JSON, the file that ranx's `Report.save`
 * writes beside `compare` (ranking ADR 0017): `{ comparison, evaluation,
 * design, test, coverage, verdicts }` for one baseline and its changes, or
 * `{ …, families }` for every pair, with a 2-space indent and no time and no
 * hash, so the same result gives the same bytes. Reading and writing the file
 * is the host's.
 */
export class JsonVerdicts {
  /**
   * The result that `stringify` wrote, each difference a `DifferenceInterval`,
   * and a key that the format does not know left out. A value of another shape,
   * the gate's rules included (an open gate's primary verdict is better; a
   * closed gate's secondary verdicts are inconclusive or untested), is a
   * RefusedDataError that names its path, such as `$.verdicts[0].primary`. A
   * tested verdict with no simultaneous interval is a file written before
   * verdicts had one (ADR 0019): a RefusedDataError that says to compare the
   * runs again; so is a test with no marginal interval and a tested verdict
   * with no means or no effect size (ADR 0022), whose means must differ by its
   * observed difference. A better or worse verdict takes a half-line from 0,
   * and an inconclusive one two bounds, low at most high, at a level in (0, 1),
   * or none: another pairing is a RefusedDataError. A coverage that has no
   * entry for a run of the design, or has one for a run outside it, which
   * `compareRuns` never gives, is a RefusedDataError that names the comparison
   * and each such run.
   */
  parse(text: string): ComparisonResult {
    const root = object(
      parseJson(
        text,
        ({ message }) => `The verdicts JSON is not JSON: ${message}`,
      ),
      '$',
    );
    const design = object(root.design, '$.design');
    const declared = {
      comparison: string(root.comparison, '$.comparison'),
      evaluation: string(root.evaluation, '$.evaluation'),
      test: readTest(root.test),
    };
    const kind = oneOf(design.kind, '$.design.kind', [
      'many-to-one',
      'all-pairs',
    ]);
    if (kind === 'many-to-one') {
      const manyToOne: ManyToOneDesign = {
        kind,
        baseline: string(design.baseline, '$.design.baseline'),
        changes: atLeastOne(design.changes, '$.design.changes', string),
        primary: string(design.primary, '$.design.primary'),
        secondaries: array(design.secondaries, '$.design.secondaries', string),
      };
      const result: ManyToOneResult = {
        ...declared,
        design: manyToOne,
        coverage: readCoverage(root.coverage, declared.comparison, manyToOne),
        verdicts: atLeastOne(root.verdicts, '$.verdicts', changeVerdicts),
      };
      return result;
    }
    const allPairs: AllPairsDesign = {
      kind,
      systems: atLeastTwo(design.systems, '$.design.systems', string),
      measures: atLeastOne(design.measures, '$.design.measures', string),
    };
    const result: AllPairsResult = {
      ...declared,
      design: allPairs,
      coverage: readCoverage(root.coverage, declared.comparison, allPairs),
      families: array(root.families, '$.families', (value, at) => {
        const family = object(value, at);
        return {
          measure: string(family.measure, `${at}.measure`),
          pairs: array(family.pairs, `${at}.pairs`, pairVerdict),
        };
      }),
    };
    return result;
  }

  /**
   * The settings first, then each run's coverage, then the verdicts: the
   * JSON with a 2-space indent, ending with a newline.
   */
  stringify(result: ComparisonResult): string {
    const { comparison, evaluation, design, test, coverage, ...verdicts } =
      result;
    return `${JSON.stringify(
      { comparison, evaluation, design, test, coverage, ...verdicts },
      undefined,
      2,
    )}\n`;
  }
}

type Read<T> = (value: unknown, at: string) => T;

function refused(
  at: string,
  expected: string,
  value: unknown,
): RefusedDataError {
  return new RefusedDataError(
    `${at} of the verdicts JSON is ${expected}, not ${JSON.stringify(value)}`,
  );
}

function object(value: unknown, at: string): Readonly<Record<string, unknown>> {
  if (!isJsonObject(value)) throw refused(at, 'an object', value);
  return value;
}

function string(value: unknown, at: string): string {
  if (typeof value !== 'string') throw refused(at, 'a string', value);
  return value;
}

function number(value: unknown, at: string): number {
  if (typeof value !== 'number') throw refused(at, 'a number', value);
  return value;
}

function oneOf<const R extends string>(
  value: unknown,
  at: string,
  results: readonly R[],
): R {
  const found = results.find((result) => result === value);
  if (found === undefined)
    throw refused(
      at,
      `one of ${results.map((result) => JSON.stringify(result)).join(', ')}`,
      value,
    );
  return found;
}

function array<T>(value: unknown, at: string, each: Read<T>): T[] {
  if (!Array.isArray(value)) throw refused(at, 'an array', value);
  return value.map((item: unknown, index) => each(item, `${at}[${index}]`));
}

function atLeastOne<T>(
  value: unknown,
  at: string,
  each: Read<T>,
): readonly [T, ...T[]] {
  const [head, ...tail] = array(value, at, each);
  if (head === undefined)
    throw refused(at, 'an array of 1 item or more', value);
  return [head, ...tail];
}

function atLeastTwo<T>(
  value: unknown,
  at: string,
  each: Read<T>,
): readonly [T, T, ...T[]] {
  const [one, two, ...more] = array(value, at, each);
  if (one === undefined || two === undefined)
    throw refused(at, 'an array of 2 items or more', value);
  return [one, two, ...more];
}

function readTest(value: unknown): ComparisonTest {
  const test = object(value, '$.test');
  return {
    resamples: number(test.resamples, '$.test.resamples'),
    seed: number(test.seed, '$.test.seed'),
    interval: marginalInterval(test.interval, '$.test.interval'),
  };
}

// The marginal interval of a comparison's verdicts: the BCa method at a level
// above 0 and below 1, its quantiles read by a method of numpy.quantile. A
// percentile interval is a file written before the marginal interval was BCa
// (ADR 0023): a RefusedDataError that says to compare the runs again.
function marginalInterval(value: unknown, at: string): MarginalInterval {
  const read = object(
    written(value, at, 'a comparison named its marginal interval'),
    at,
  );
  if (read.method === 'percentile')
    throw new RefusedDataError(
      `${at}.method of the verdicts JSON is "percentile": the file was written before the marginal interval was BCa; compare the runs again`,
    );
  const level = number(read.level, `${at}.level`);
  if (!(level > 0 && level < 1))
    throw refused(`${at}.level`, 'a level above 0 and below 1', level);
  return {
    method: oneOf(read.method, `${at}.method`, ['bca']),
    level,
    quantile: oneOf(read.quantile, `${at}.quantile`, quantileMethodNames),
  };
}

// compareRuns gives the coverage of each run of the design and of no other run,
// so a file that lacks one or holds another is not its result. A copy of
// compareRuns' check (copied-code.md).
function readCoverage(
  value: unknown,
  comparison: string,
  design: ManyToOneDesign | AllPairsDesign,
): Coverage {
  const coverage = object(value, '$.coverage');
  const k = number(coverage.k, '$.coverage.k');
  const unjudged: Readonly<Record<string, number>> = Object.fromEntries(
    Object.entries(object(coverage.unjudged, '$.coverage.unjudged')).map(
      ([run, share]) => [run, number(share, `$.coverage.unjudged.${run}`)],
    ),
  );
  const { systems } = ComparisonDesign.from(design);
  const uncovered = systems.filter(
    (system) => !Object.hasOwn(unjudged, system),
  );
  if (uncovered.length > 0)
    throw new RefusedDataError(
      `$.coverage.unjudged of the verdicts JSON: ${comparison} compares ${uncovered.join(', ')}, and no coverage is of ${uncovered.length === 1 ? 'it' : 'them'}; coverage of: ${Object.keys(unjudged).join(', ')}`,
    );
  const compared = new Set<string>(systems);
  const outside = Object.keys(unjudged).filter((run) => !compared.has(run));
  if (outside.length > 0)
    throw new RefusedDataError(
      `$.coverage.unjudged of the verdicts JSON: ${comparison} does not compare ${outside.join(', ')}, and coverage is of ${outside.length === 1 ? 'it' : 'them'}; ${comparison} compares: ${systems.join(', ')}`,
    );
  return { k, unjudged };
}

function counts(
  verdict: Readonly<Record<string, unknown>>,
  at: string,
): Omit<UntestedVerdict, 'result'> {
  return {
    name: string(verdict.name, `${at}.name`),
    improvements: number(verdict.improvements, `${at}.improvements`),
    regressions: number(verdict.regressions, `${at}.regressions`),
    ties: number(verdict.ties, `${at}.ties`),
    tests: number(verdict.tests, `${at}.tests`),
  };
}

function tested(value: unknown, at: string): TestedVerdict {
  const verdict = object(value, at);
  const difference = object(verdict.difference, `${at}.difference`);
  const observed = number(difference.observed, `${at}.difference.observed`);
  const p = number(verdict.p, `${at}.p`);
  return {
    ...counts(verdict, at),
    result: oneOf(verdict.result, `${at}.result`, [
      'better',
      'worse',
      'inconclusive',
    ]),
    difference: new DifferenceInterval(
      number(difference.low, `${at}.difference.low`),
      number(difference.high, `${at}.difference.high`),
      observed,
    ),
    p,
    smallestP: smallestP(verdict.smallestP, `${at}.smallestP`, p),
    resamples: number(verdict.resamples, `${at}.resamples`),
    nResamples: number(verdict.nResamples, `${at}.nResamples`),
    means: means(verdict.means, `${at}.means`, observed),
    effectSize: effectSize(verdict.effectSize, `${at}.effectSize`),
  };
}

// A key that files written before a verdict carried it lack: a RefusedDataError
// that says to compare the runs again.
function written(value: unknown, at: string, carried: string): unknown {
  if (value === undefined)
    throw new RefusedDataError(
      `${at} of the verdicts JSON is missing: the file was written before ${carried}; compare the runs again`,
    );
  return value;
}

// The means of a tested verdict: two numbers whose difference, change −
// baseline, is the observed difference, as compareRuns writes them.
function means(
  value: unknown,
  at: string,
  observed: number,
): TestedVerdict['means'] {
  const read = object(
    written(value, at, 'a verdict carried the means of its runs'),
    at,
  );
  const baseline = number(read.baseline, `${at}.baseline`);
  const change = number(read.change, `${at}.change`);
  if (change - baseline !== observed)
    throw refused(
      at,
      `means whose difference is the observed difference (${observed})`,
      read,
    );
  return { baseline, change };
}

// The effect size of a tested verdict, by its kind.
function effectSize(value: unknown, at: string): EffectSize {
  const read = object(
    written(value, at, 'a verdict carried its effect size'),
    at,
  );
  const kind = oneOf(read.kind, `${at}.kind`, ['standardized', 'constant']);
  if (kind === 'standardized')
    return { kind, value: number(read.value, `${at}.value`) };
  return { kind, difference: number(read.difference, `${at}.difference`) };
}

// The smallest p of a tested verdict: above 0, at most 1 and at most its p.
function smallestP(value: unknown, at: string, p: number): number {
  const read = number(
    written(value, at, 'a verdict carried its smallest p'),
    at,
  );
  if (!(read > 0 && read <= 1))
    throw refused(at, 'a p above 0 and at most 1', read);
  if (!(read <= p)) throw refused(at, `a number at most p (${p})`, read);
  return read;
}

// A score's verdict: untested by its result, else tested with its adjusted p
// and one of the results that its place allows.
function scored<const R extends Decided>(
  value: unknown,
  at: string,
  results: readonly R[],
): Allowed<R> | UntestedScore {
  const score = object(value, at);
  if (score.result === 'untested') {
    const verdict = object(score.verdict, `${at}.verdict`);
    return {
      verdict: {
        ...counts(verdict, `${at}.verdict`),
        result: oneOf(verdict.result, `${at}.verdict.result`, ['untested']),
      },
      result: 'untested',
    };
  }
  return adjusted(score, at, results);
}

// The adjusted verdicts whose result is one of R.
type Allowed<R extends Decided> = Extract<
  AdjustedVerdict,
  { readonly result: R }
>;

const allowed = <R extends Decided>(
  verdict: AdjustedVerdict,
  results: readonly R[],
): verdict is Allowed<R> => results.some((result) => result === verdict.result);

// A tested score: its result one of those that its place allows, and its
// simultaneous interval the kind that its result takes (ADR 0019).
function adjusted<const R extends Decided>(
  value: unknown,
  at: string,
  results: readonly R[],
): Allowed<R> {
  const score = object(value, at);
  const verdict = tested(score.verdict, `${at}.verdict`);
  const adjustedP = number(score.adjusted, `${at}.adjusted`);
  const result: Decided = oneOf(score.result, `${at}.result`, results);
  const read: AdjustedVerdict =
    result === 'inconclusive'
      ? {
          verdict,
          adjusted: adjustedP,
          result,
          simultaneous: twoSided(score.simultaneous, `${at}.simultaneous`),
        }
      : {
          verdict,
          adjusted: adjustedP,
          result,
          simultaneous: halfLine(score.simultaneous, `${at}.simultaneous`),
        };
  // oneOf has read the result from results, so this holds.
  if (!allowed(read, results))
    throw refused(
      `${at}.result`,
      `one of ${results.map((each) => JSON.stringify(each)).join(', ')}`,
      result,
    );
  return read;
}

function interval(value: unknown, at: string) {
  return object(
    written(value, at, 'a verdict carried its simultaneous interval'),
    at,
  );
}

// The interval of an inconclusive score: two bounds, low at most high, at a
// local level alpha above 0 and below 1, or none. A file whose interval has a
// level in place of alpha was written before #9202: compare the runs again.
function twoSided(value: unknown, at: string): TwoSidedInterval {
  const read = interval(value, at);
  const bounds = oneOf(read.bounds, `${at}.bounds`, ['both', 'none']);
  if (bounds === 'none') return { bounds };
  const alpha = number(
    written(
      read.alpha,
      `${at}.alpha`,
      'an inconclusive interval carried its local level alpha',
    ),
    `${at}.alpha`,
  );
  if (!(alpha > 0 && alpha < 1))
    throw refused(`${at}.alpha`, 'a level above 0 and below 1', alpha);
  const low = number(read.low, `${at}.low`);
  const high = number(read.high, `${at}.high`);
  if (!(low <= high))
    throw refused(`${at}.high`, `a number at least low (${low})`, high);
  return { bounds, alpha, low, high };
}

// The interval of a better or worse score: a half-line from 0.
function halfLine(value: unknown, at: string): HalfLineInterval {
  const read = interval(value, at);
  const bounds = oneOf(read.bounds, `${at}.bounds`, ['low', 'high']);
  if (bounds === 'low') return { bounds, low: zero(read.low, `${at}.low`) };
  return { bounds, high: zero(read.high, `${at}.high`) };
}

function zero(value: unknown, at: string): 0 {
  if (value !== 0) throw refused(at, '0', value);
  return value;
}

function changeVerdicts(value: unknown, at: string): ChangeVerdicts {
  const change = object(value, at);
  const ids = {
    baseline: string(change.baseline, `${at}.baseline`),
    change: string(change.change, `${at}.change`),
    family: number(change.family, `${at}.family`),
  };
  const gate = oneOf(change.gate, `${at}.gate`, ['open', 'closed']);
  if (gate === 'open')
    return {
      ...ids,
      gate,
      primary: adjusted(change.primary, `${at}.primary`, ['better']),
      secondaries: array(
        change.secondaries,
        `${at}.secondaries`,
        (item, path) => scored(item, path, ['better', 'worse', 'inconclusive']),
      ),
    };
  return {
    ...ids,
    gate,
    primary: scored(change.primary, `${at}.primary`, ['worse', 'inconclusive']),
    secondaries: array(change.secondaries, `${at}.secondaries`, (item, path) =>
      scored(item, path, ['inconclusive']),
    ),
  };
}

function pairVerdict(value: unknown, at: string): PairVerdict {
  const pair = object(value, at);
  return {
    first: string(pair.first, `${at}.first`),
    second: string(pair.second, `${at}.second`),
    ...scored(pair, at, ['better', 'worse', 'inconclusive']),
  };
}
