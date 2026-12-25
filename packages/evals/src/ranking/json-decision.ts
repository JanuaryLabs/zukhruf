import { quantileMethodNames } from '@zukhruf/statistics';

import { isJsonObject } from '../json/is-json-object.ts';
import { parseJson } from '../json/parse-json.ts';
import { RefusedDataError } from '../refused-data-error.ts';
import { ALPHA } from '../scoring/paired-comparison.ts';
import {
  type DecisionRule,
  type Guardrail,
  type GuardrailOutcome,
  type Margin,
  type MeasureOutcome,
  type OneSidedBound,
  type SecondaryOutcome,
  type SuccessOutcome,
  applyDecisionRule,
  deteriorationAlpha,
  guardrailStatus,
  nonInferiorityThreshold,
  successStatus,
  superiorityAlpha,
} from '../scoring/risk-aware-decision.ts';
import type { ComparisonTest, MarginalInterval } from './comparison-result.ts';
import type { DecisionResult } from './decision-result.ts';

/**
 * A decision of runs as JSON (ADR 0020), in the form of the verdicts JSON of
 * `JsonVerdicts`: `{ name, evaluation, baseline, change, rule, test,
 * decision, measures }`, with a 2-space indent and no time and no hash, so the
 * same result gives the same bytes. The file holds all that a reader needs to
 * check the decision: the declared rule, and each measure's means, its
 * one-sided bounds with their levels and thresholds, and its status. Reading
 * and writing the file is the host's.
 */
export class JsonDecision {
  /**
   * The result that `stringify` wrote, a key that the format does not know left
   * out. A value of another shape is a RefusedDataError that names its path,
   * such as `$.measures[0].status`, and so is a value that contradicts the
   * rule: a rule with no success measure and no guardrail or with a measure
   * named twice, a margin that is not one finite number above 0, a relative
   * margin of a measure whose baseline mean is not above 0, a test with no
   * marginal interval or a percentile one (written before the interval was BCa:
   * decide the runs again), a paired count that is not a whole number of 0 or
   * more or fewer than its ties, a difference that is not change − baseline,
   * two bounds that one distribution cannot give, measures that are not the
   * rule's in its order, a bound on the side that its direction does not test
   * or at another level or threshold than the rule gives, a status that its
   * bounds do not give, a secondary interval at another level or with a low
   * above its high, and a decision that the statuses do not give.
   */
  parse(text: string): DecisionResult {
    const root = object(
      parseJson(
        text,
        ({ message }) => `The decision JSON is not JSON: ${message}`,
      ),
      '$',
    );
    const rule = readRule(root.rule);
    const expected = [
      ...rule.success.map((measure) => ({ role: 'success', measure }) as const),
      ...rule.guardrails.map(
        (guardrail) => ({ role: 'guardrail', ...guardrail }) as const,
      ),
      ...rule.secondaries.map(
        (measure) => ({ role: 'secondary', measure }) as const,
      ),
    ];
    const read = array(root.measures, '$.measures', (value) => value);
    if (read.length !== expected.length)
      throw refused(
        '$.measures',
        `the ${expected.length} measures of the rule`,
        root.measures,
      );
    const measures = expected.map((declared, index): MeasureOutcome => {
      const at = `$.measures[${index}]`;
      const value = object(read[index], at);
      oneOf(value.role, `${at}.role`, [declared.role]);
      const measured = {
        measure: oneOf(value.measure, `${at}.measure`, [declared.measure]),
        higherIsBetter: boolean(value.higherIsBetter, `${at}.higherIsBetter`),
        ...counts(value, at),
      };
      switch (declared.role) {
        case 'success':
          return successOutcome(value, at, measured, rule);
        case 'guardrail':
          return guardrailOutcome(value, at, measured, declared, rule);
        case 'secondary':
          return secondaryOutcome(value, at, measured);
      }
    });
    const decision = oneOf(root.decision, '$.decision', ['ship', 'dont-ship']);
    const given = applyDecisionRule(measures);
    if (decision !== given)
      throw refused(
        '$.decision',
        `${JSON.stringify(given)}, which the statuses give`,
        decision,
      );
    return {
      name: string(root.name, '$.name'),
      evaluation: string(root.evaluation, '$.evaluation'),
      baseline: string(root.baseline, '$.baseline'),
      change: string(root.change, '$.change'),
      rule,
      test: readTest(root.test),
      decision,
      measures,
    };
  }

  /**
   * The settings first, then the decision, then each measure: the JSON with a
   * 2-space indent, ending with a newline.
   */
  stringify(result: DecisionResult): string {
    const {
      name,
      evaluation,
      baseline,
      change,
      rule,
      test,
      decision,
      measures,
    } = result;
    return `${JSON.stringify(
      { name, evaluation, baseline, change, rule, test, decision, measures },
      undefined,
      2,
    )}\n`;
  }
}

type Measured = {
  readonly measure: string;
  readonly higherIsBetter: boolean;
  readonly paired: number;
  readonly ties: number;
};

type Read<T> = (value: unknown, at: string) => T;

function refused(
  at: string,
  expected: string,
  value: unknown,
): RefusedDataError {
  return new RefusedDataError(
    `${at} of the decision JSON is ${expected}, not ${JSON.stringify(value)}`,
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

function boolean(value: unknown, at: string): boolean {
  if (typeof value !== 'boolean') throw refused(at, 'a boolean', value);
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

// A key that a file written before the format carried it lacks: a
// RefusedDataError that says to decide the runs again.
function written(value: unknown, at: string, carried: string): unknown {
  if (value === undefined)
    throw new RefusedDataError(
      `${at} of the decision JSON is missing: the file was written before ${carried}; decide the runs again`,
    );
  return value;
}

function readTest(value: unknown): ComparisonTest {
  const test = object(value, '$.test');
  return {
    resamples: number(test.resamples, '$.test.resamples'),
    seed: number(test.seed, '$.test.seed'),
    interval: marginalInterval(test.interval, '$.test.interval'),
  };
}

// The marginal interval that the decision's bounds are cut from: the BCa
// method at a level above 0 and below 1, its quantiles read by a method of
// numpy.quantile. A percentile interval is a file written before the marginal
// interval was BCa (ADR 0023): a RefusedDataError that says to decide the runs
// again.
function marginalInterval(value: unknown, at: string): MarginalInterval {
  const read = object(
    written(value, at, 'a decision named its marginal interval'),
    at,
  );
  if (read.method === 'percentile')
    throw new RefusedDataError(
      `${at}.method of the decision JSON is "percentile": the file was written before the marginal interval was BCa; decide the runs again`,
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

function readMargin(value: unknown, at: string): Margin {
  const margin = object(value, at);
  const keys = Object.keys(margin).filter(
    (key) => key === 'absolute' || key === 'relative',
  );
  const [key] = keys;
  if (key === undefined || keys.length > 1)
    throw refused(at, 'one of { "absolute": … } and { "relative": … }', value);
  const size = number(margin[key], `${at}.${key}`);
  if (!(Number.isFinite(size) && size > 0))
    throw refused(`${at}.${key}`, 'a finite number above 0', size);
  return key === 'absolute' ? { absolute: size } : { relative: size };
}

function readRule(value: unknown): DecisionRule {
  const rule = object(value, '$.rule');
  const success = array(rule.success, '$.rule.success', string);
  const guardrails = array(
    rule.guardrails,
    '$.rule.guardrails',
    (item, at): Guardrail => {
      const guardrail = object(item, at);
      return {
        measure: string(guardrail.measure, `${at}.measure`),
        margin: readMargin(guardrail.margin, `${at}.margin`),
      };
    },
  );
  const secondaries = array(rule.secondaries, '$.rule.secondaries', string);
  const names = [
    ...success,
    ...guardrails.map(({ measure }) => measure),
    ...secondaries,
  ];
  const twice = names.find((name, at) => names.indexOf(name) !== at);
  if (twice !== undefined)
    throw refused('$.rule', 'a rule that names each measure once', value);
  const [first, ...more] = success;
  if (first !== undefined)
    return { success: [first, ...more], guardrails, secondaries };
  const [head, ...tail] = guardrails;
  if (head === undefined)
    throw refused(
      '$.rule',
      'a rule with a success measure or a guardrail',
      value,
    );
  return { success, guardrails: [head, ...tail], secondaries };
}

// The tests in both runs, a whole number of 0 or more, and the ties among
// them.
function counts(value: Readonly<Record<string, unknown>>, at: string) {
  const paired = number(value.paired, `${at}.paired`);
  if (!(Number.isInteger(paired) && paired >= 0))
    throw refused(`${at}.paired`, 'a whole number of 0 or more', paired);
  const ties = number(value.ties, `${at}.ties`);
  if (!(Number.isInteger(ties) && ties >= 0 && ties <= paired))
    throw refused(
      `${at}.ties`,
      `a whole number from 0 to paired (${paired})`,
      ties,
    );
  return { paired, ties };
}

// The two means and their difference, which is change − baseline up to the
// rounding of the two ratio-of-sums means (1e-9 of the larger mean, or of 1).
function means(value: Readonly<Record<string, unknown>>, at: string) {
  const baseline = number(value.baseline, `${at}.baseline`);
  const change = number(value.change, `${at}.change`);
  const difference = number(value.difference, `${at}.difference`);
  const tolerance = 1e-9 * Math.max(1, Math.abs(baseline), Math.abs(change));
  if (!(Math.abs(difference - (change - baseline)) <= tolerance))
    throw refused(
      `${at}.difference`,
      `change − baseline (${change - baseline})`,
      difference,
    );
  return { baseline, change, difference };
}

// The two bounds of one measure, a test's and its deterioration test's, are
// quantiles of one bootstrap distribution on opposite sides: the low one lies
// at or below the high one, since the levels of a decision put less than half
// of the distribution beyond either.
function ordered(
  at: string,
  [name, test]: readonly [string, OneSidedBound],
  deterioration: OneSidedBound,
): void {
  const [lowAt, low, highAt, high] =
    test.low === undefined
      ? ['deterioration', deterioration.low, name, test.high]
      : [name, test.low, 'deterioration', deterioration.high];
  if (low !== undefined && high !== undefined && low > high)
    throw refused(
      `${at}.${highAt}.high`,
      `a number at least ${lowAt}.low (${low}), as both are quantiles of one distribution`,
      high,
    );
}

// A bound of the side, level and threshold that the rule gives the test.
function bound(
  value: unknown,
  at: string,
  {
    side,
    level,
    threshold,
  }: {
    readonly side: 'low' | 'high';
    readonly level: number;
    readonly threshold: number;
  },
): OneSidedBound {
  const read = object(value, at);
  if (read.level !== level)
    throw refused(`${at}.level`, `${level}, which the rule gives`, read.level);
  if (read.threshold !== threshold)
    throw refused(
      `${at}.threshold`,
      `${threshold}, which the rule gives`,
      read.threshold,
    );
  const other = side === 'low' ? 'high' : 'low';
  if (read[other] !== undefined)
    throw refused(
      `${at}.${other}`,
      `missing: the test reads the ${side} bound`,
      read[other],
    );
  const boundAt = `${at}.${side}`;
  return side === 'low'
    ? { level, threshold, low: number(read.low, boundAt) }
    : { level, threshold, high: number(read.high, boundAt) };
}

// The bound that claims the change better than the threshold: low where
// higher is better, high where lower is; the deterioration bound takes the
// other side.
const betterSide = (higherIsBetter: boolean) =>
  higherIsBetter ? 'low' : 'high';
const worseSide = (higherIsBetter: boolean) =>
  higherIsBetter ? 'high' : 'low';

function given<const S extends string>(
  value: unknown,
  at: string,
  statuses: readonly S[],
  computed: S,
): S {
  const status = oneOf(value, at, statuses);
  if (status !== computed)
    throw refused(
      at,
      `${JSON.stringify(computed)}, which its bounds give`,
      status,
    );
  return status;
}

function successOutcome(
  value: Readonly<Record<string, unknown>>,
  at: string,
  measured: Measured,
  rule: DecisionRule,
): SuccessOutcome {
  if (value.status === 'untested')
    return { role: 'success', ...measured, status: 'untested' };
  const { higherIsBetter } = measured;
  const bounds = {
    superiority: bound(value.superiority, `${at}.superiority`, {
      side: betterSide(higherIsBetter),
      level: 1 - superiorityAlpha(rule),
      threshold: 0,
    }),
    deterioration: bound(value.deterioration, `${at}.deterioration`, {
      side: worseSide(higherIsBetter),
      level: 1 - deteriorationAlpha(rule),
      threshold: 0,
    }),
  };
  ordered(at, ['superiority', bounds.superiority], bounds.deterioration);
  return {
    role: 'success',
    ...measured,
    ...means(value, at),
    status: given(
      value.status,
      `${at}.status`,
      ['won', 'lost', 'neutral'],
      successStatus(bounds),
    ),
    ...bounds,
  };
}

function guardrailOutcome(
  value: Readonly<Record<string, unknown>>,
  at: string,
  measured: Measured,
  { measure, margin: declared }: Guardrail,
  rule: DecisionRule,
): GuardrailOutcome {
  const margin = readMargin(value.margin, `${at}.margin`);
  if (
    margin.absolute !== declared.absolute ||
    margin.relative !== declared.relative
  )
    throw refused(
      `${at}.margin`,
      `${JSON.stringify(declared)}, the rule's margin`,
      value.margin,
    );
  if (value.status === 'untested')
    return { role: 'guardrail', ...measured, margin, status: 'untested' };
  const { higherIsBetter } = measured;
  const read = means(value, at);
  if (margin.relative !== undefined && !(read.baseline > 0))
    throw refused(
      `${at}.baseline`,
      `a mean above 0, as the relative margin of ${measure} is a share of it`,
      read.baseline,
    );
  const bounds = {
    nonInferiority: bound(value.nonInferiority, `${at}.nonInferiority`, {
      side: betterSide(higherIsBetter),
      level: 1 - ALPHA,
      threshold: nonInferiorityThreshold(
        { measure, margin },
        read.baseline,
        higherIsBetter,
      ),
    }),
    deterioration: bound(value.deterioration, `${at}.deterioration`, {
      side: worseSide(higherIsBetter),
      level: 1 - deteriorationAlpha(rule),
      threshold: 0,
    }),
  };
  ordered(at, ['nonInferiority', bounds.nonInferiority], bounds.deterioration);
  return {
    role: 'guardrail',
    ...measured,
    margin,
    ...read,
    status: given(
      value.status,
      `${at}.status`,
      ['safe', 'lost', 'neutral'],
      guardrailStatus(bounds),
    ),
    ...bounds,
  };
}

function secondaryOutcome(
  value: Readonly<Record<string, unknown>>,
  at: string,
  measured: Measured,
): SecondaryOutcome {
  if (value.status === 'untested')
    return { role: 'secondary', ...measured, status: 'untested' };
  oneOf(value.status, `${at}.status`, ['reported']);
  const interval = object(value.interval, `${at}.interval`);
  const level = 1 - ALPHA;
  if (interval.level !== level)
    throw refused(
      `${at}.interval.level`,
      `${level}, the level of a secondary interval`,
      interval.level,
    );
  const low = number(interval.low, `${at}.interval.low`);
  const high = number(interval.high, `${at}.interval.high`);
  if (!(low <= high))
    throw refused(
      `${at}.interval.high`,
      `a number at least low (${low})`,
      high,
    );
  return {
    role: 'secondary',
    ...measured,
    ...means(value, at),
    status: 'reported',
    interval: { level, low, high },
  };
}
