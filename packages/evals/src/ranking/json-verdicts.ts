import { DifferenceInterval } from '@zukhruf/statistics';

import type { PairVerdict } from '../scoring/all-pairs-verdicts.ts';
import type {
  AdjustedVerdict,
  ChangeVerdicts,
  UntestedScore,
} from '../scoring/many-to-one-verdicts.ts';
import type {
  TestedVerdict,
  UntestedVerdict,
} from '../scoring/paired-comparison.ts';
import type {
  AllPairsResult,
  ComparisonResult,
  Coverage,
  Declared,
  ManyToOneResult,
} from './comparison-result.ts';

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
   * and a key that the format does not know left out. A value of another
   * shape, the gate's rules included (an open gate's primary verdict is
   * better; a closed gate's secondary verdicts are inconclusive or untested),
   * is a SyntaxError that names its path, such as `$.verdicts[0].primary`.
   */
  parse(text: string): ComparisonResult {
    const root = object(JSON.parse(text), '$');
    const design = object(root.design, '$.design');
    const declared: Declared = {
      comparison: string(root.comparison, '$.comparison'),
      evaluation: string(root.evaluation, '$.evaluation'),
      test: readTest(root.test),
    };
    const coverage = readCoverage(root.coverage);
    const kind = oneOf(design.kind, '$.design.kind', [
      'many-to-one',
      'all-pairs',
    ]);
    if (kind === 'many-to-one') {
      const result: ManyToOneResult = {
        ...declared,
        design: {
          kind,
          baseline: string(design.baseline, '$.design.baseline'),
          changes: atLeastOne(design.changes, '$.design.changes', string),
          primary: string(design.primary, '$.design.primary'),
          secondaries: array(
            design.secondaries,
            '$.design.secondaries',
            string,
          ),
        },
        coverage,
        verdicts: atLeastOne(root.verdicts, '$.verdicts', changeVerdicts),
      };
      return result;
    }
    const result: AllPairsResult = {
      ...declared,
      design: {
        kind,
        systems: atLeastTwo(design.systems, '$.design.systems', string),
        measures: atLeastOne(design.measures, '$.design.measures', string),
      },
      coverage,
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

function refused(at: string, expected: string, value: unknown): SyntaxError {
  return new SyntaxError(
    `${at} of the verdicts JSON is ${expected}, not ${JSON.stringify(value)}`,
  );
}

function object(value: unknown, at: string): Readonly<Record<string, unknown>> {
  if (!isObject(value)) throw refused(at, 'an object', value);
  return value;
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function readTest(value: unknown): Declared['test'] {
  const test = object(value, '$.test');
  return {
    resamples: number(test.resamples, '$.test.resamples'),
    seed: number(test.seed, '$.test.seed'),
  };
}

function readCoverage(value: unknown): Coverage {
  const coverage = object(value, '$.coverage');
  return {
    k: number(coverage.k, '$.coverage.k'),
    unjudged: Object.fromEntries(
      Object.entries(object(coverage.unjudged, '$.coverage.unjudged')).map(
        ([run, unjudged]) => [
          run,
          number(unjudged, `$.coverage.unjudged.${run}`),
        ],
      ),
    ),
  };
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
      number(difference.observed, `${at}.difference.observed`),
    ),
    p: number(verdict.p, `${at}.p`),
    resamples: number(verdict.resamples, `${at}.resamples`),
    nResamples: number(verdict.nResamples, `${at}.nResamples`),
  };
}

// A score's verdict: untested by its result, else tested with its adjusted p
// and one of the results that its place allows.
function scored<const R extends Decided>(
  value: unknown,
  at: string,
  results: readonly R[],
): AdjustedVerdict<R> | UntestedScore {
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

function adjusted<const R extends Decided>(
  value: unknown,
  at: string,
  results: readonly R[],
): AdjustedVerdict<R> {
  const score = object(value, at);
  return {
    verdict: tested(score.verdict, `${at}.verdict`),
    adjusted: number(score.adjusted, `${at}.adjusted`),
    result: oneOf(score.result, `${at}.result`, results),
  };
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
