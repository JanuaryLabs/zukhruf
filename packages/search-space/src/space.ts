import { hash } from 'node:crypto';

import { nth } from './nth.ts';

/** A level's value: what a configuration holds for its factor. */
export type Scalar = string | number | boolean;

/** One value a factor may take, with the reason it is in the space (ADR 0003). */
export type Level = {
  readonly value: Scalar;
  readonly source: string;
  /** Factors that exist only in configurations that choose this level (ADR 0002). */
  readonly factors?: Factors;
};

/** The ends of a range, both included, and the reason it is in the space (ADR 0003). */
export type RangeBounds = {
  readonly low: number;
  readonly high: number;
  readonly source: string;
};

/**
 * A numeric factor from `low` to `high`, both included (ADR 0007). Each kind is its own member, so a
 * step and a log scale cannot be set together, and no step is ever assumed.
 */
export type Range =
  /** Every integer. */
  | (RangeBounds & {
      readonly type: 'int';
      readonly step?: never;
      readonly log?: never;
    })
  | (RangeBounds & {
      readonly type: 'int';
      readonly step: number;
      readonly log?: never;
    })
  | (RangeBounds & {
      readonly type: 'int';
      readonly log: true;
      readonly step?: never;
    })
  /** Continuous. */
  | (RangeBounds & {
      readonly type: 'float';
      readonly step?: never;
      readonly log?: never;
    })
  | (RangeBounds & {
      readonly type: 'float';
      readonly step: number;
      readonly log?: never;
    })
  /** Continuous, drawn on a log scale. */
  | (RangeBounds & {
      readonly type: 'float';
      readonly log: true;
      readonly step?: never;
    });

type SteppedRange = Extract<Range, { readonly step: number }>;
/** A float range with no step: it holds no list of values. */
export type ContinuousRange = Extract<
  Range,
  { readonly type: 'float'; readonly step?: never }
>;
type FiniteRange = Exclude<Range, ContinuousRange>;

/** A factor's domain: its cited levels, or one range. */
export type Factor = readonly [Level, ...Level[]] | Range;

export type Factors = {
  readonly [name: string]: Factor;
};

/** The levels of a factor that own no factors. */
export type PlainLevel<L> = L extends { readonly factors: Factors } ? never : L;

/** The levels of a factor that own factors (ADR 0002). */
export type ParentLevel<L> = L extends { readonly factors: Factors }
  ? L
  : never;

/**
 * The values a list of levels contributes. Its plain levels share one member, whose value is the
 * union of theirs, so a space of many independent factors stays a small union; each level that owns
 * factors is a member of its own, with the values of those factors (ADR 0002).
 */
export type LevelValues<N extends PropertyKey, L> =
  | ([PlainLevel<L>] extends [never]
      ? never
      : { readonly [K in N]: Extract<PlainLevel<L>, Level>['value'] })
  | (ParentLevel<L> extends infer P
      ? P extends {
          readonly value: Scalar;
          readonly factors: infer C extends Factors;
        }
        ? { readonly [K in N]: P['value'] } & Values<C>
        : never
      : never);

/** The values the factor `N` of the domain `D` contributes. */
export type FactorValues<N extends PropertyKey, D> = D extends Range
  ? { readonly [K in N]: number }
  : D extends readonly (infer L)[]
    ? LevelValues<N, L>
    : never;

/**
 * The intersection over the factors of each factor's union. Each union is boxed in a tuple so that the
 * intersection is taken between factors, not between the members of one factor's union.
 */
export type BoxedIntersection<F extends Factors> = {
  [K in keyof F]: (box: [FactorValues<K, F[K]>]) => void;
}[keyof F] extends (box: infer I) => void
  ? I
  : never;

/** The values of one configuration of the space `F`: a union with one member per branch (ADR 0002). */
export type Values<F extends Factors> =
  BoxedIntersection<F> extends infer B extends readonly [unknown]
    ? B[0] extends infer V
      ? V extends unknown
        ? { [K in keyof V]: V[K] }
        : never
      : never
    : never;

/** Each place a factor is declared in the tree of `F`, conditional ones included: its name and its domain. */
export type DeclaredFactor<F extends Factors> = {
  [N in keyof F & string]:
    | { readonly name: N; readonly factor: F[N] }
    | (F[N] extends readonly (infer L)[]
        ? L extends { readonly factors: infer C extends Factors }
          ? DeclaredFactor<C>
          : never
        : never);
}[keyof F & string];

/** Bounds on a number; a clause with several bounds needs all of them to hold. */
export type Bound = {
  readonly gt?: number;
  readonly gte?: number;
  readonly lt?: number;
  readonly lte?: number;
};

/** What a ban asks of one factor's value: one of a list of values, or within bounds (ADR 0008). */
export type Clause = readonly [Scalar, ...Scalar[]] | Bound;

/**
 * The clause a domain accepts: a list of its own levels' values, a list of numbers or a bound for a
 * finite range, and a bound for a continuous range, which holds no list of values (ADR 0008).
 */
export type ClauseFor<D> = D extends Range
  ? D extends ContinuousRange
    ? Bound
    : readonly [number, ...number[]] | Bound
  : D extends readonly (infer L extends Level)[]
    ? readonly [L['value'], ...L['value'][]]
    : never;

/**
 * A combination that cannot run: every factor named in `when` exists and matches its clause (ADR 0008).
 * A name declared under two levels of one factor takes the clause of either declaration.
 */
export type Ban<F extends Factors> = {
  readonly when: {
    readonly [N in DeclaredFactor<F>['name']]?: ClauseFor<
      Extract<DeclaredFactor<F>, { readonly name: N }>['factor']
    >;
  };
  readonly source: string;
};

/**
 * How many configurations a space holds (ADR 0006). One number cannot tell an exact count from an
 * upper bound, so the kind says which it is. The count is a bigint: a few ranges hold more
 * configurations than a number counts exactly.
 */
export type Size =
  | { readonly kind: 'exact'; readonly count: bigint }
  /** Bans make holes; the count includes them. */
  | { readonly kind: 'atMost'; readonly count: bigint }
  /** A continuous range. */
  | { readonly kind: 'infinite' };

type FiniteSize = Exclude<Size, { readonly kind: 'infinite' }>;

/** The declaration is invalid, or values are not a configuration of the space. The message names the factor and the level. */
export class SearchSpaceError extends Error {
  override name = 'SearchSpaceError';
}

// Code-unit order, which is what JSON key sorting for the id must use (not locale order).
function compareKeys(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** One combination of levels: a value for each factor that exists under the chosen levels. */
export class Configuration<F extends Factors> {
  /** The SHA-256 of the values as JSON with sorted keys (ADR 0005). */
  readonly id: string;
  readonly values: Values<F>;

  constructor(values: Values<F>) {
    Object.freeze(values);
    this.values = values;
    // Written pair by pair: an object would put integer-like keys first, whatever the sort.
    const pairs = Object.entries(values)
      .sort(([a], [b]) => compareKeys(a, b))
      .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`);
    this.id = hash('sha256', `{${pairs.join(',')}}`, 'hex');
  }
}

/** A checked factor with the exact number of configurations it spans; designs decode it. */
export type FactorNode =
  | {
      readonly kind: 'levels';
      readonly name: string;
      readonly levels: readonly LevelNode[];
      readonly size: bigint;
    }
  | {
      readonly kind: 'steps';
      readonly name: string;
      readonly size: bigint;
      valueAt(step: number): number;
    };

export type LevelNode = {
  readonly value: Scalar;
  readonly factors: readonly FactorNode[];
  readonly size: bigint;
};

const label = (value: unknown) =>
  typeof value === 'string' ? `"${value}"` : String(value);

// Whether an argument is an object at all: JavaScript callers and declarations read from data give
// what the types rule out.
const isObject = (value: unknown): value is object =>
  value !== null && typeof value === 'object';

const isScalar = (value: unknown): value is Scalar =>
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value));

export const quoted = (names: readonly string[]) =>
  names.map((name) => `"${name}"`).join(' and ');

export const isRange = (factor: Factor): factor is Range =>
  !Array.isArray(factor);

const isStepped = (range: Range): range is SteppedRange => 'step' in range;

export const isContinuous = (range: Range): range is ContinuousRange =>
  range.type === 'float' && !isStepped(range);

const isList = (clause: Clause): clause is readonly [Scalar, ...Scalar[]] =>
  Array.isArray(clause);

// How far a value may sit from a step and still be on it, as Optuna's FloatDistribution checks;
// without it 0.1 + 0.2 is not on a step of 0.1 (ADR 0007).
const ON_STEP = 1e-8;

// The digits after the point of a number as JavaScript prints it, exponent notation included.
function countDecimals(value: number): number {
  const digits = /^-?\d+(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value));
  if (digits === null) throw new RangeError(`${value} is not a finite number.`);
  const [, fraction, exponent] = digits;
  return Math.max(0, (fraction?.length ?? 0) - Number(exponent ?? 0));
}

// toFixed takes at most 100 digits.
const MAX_DECIMALS = 100;

const decimalsIn = (range: SteppedRange) =>
  Math.max(
    countDecimals(range.low),
    countDecimals(range.high),
    countDecimals(range.step),
  );

/**
 * The values of a finite range by position. A step's value is rounded to the decimals of the
 * declaration, so a grid value and a value typed by hand have one id (ADR 0005). Not exported from the package.
 */
export class Steps {
  /** The number of values, counted exactly. */
  readonly size: bigint;
  readonly #low: number;
  readonly #width: number;
  readonly #decimals: number;

  constructor(range: FiniteRange) {
    this.#low = range.low;
    if (isStepped(range)) {
      this.#width = range.step;
      this.#decimals = decimalsIn(range);
    } else {
      // Every integer: the spacing of the integers, not a step the declaration left out.
      this.#width = 1;
      this.#decimals = 0;
    }
    // An int range is counted from its bounds as integers: a number may not hold a span above 2^53 exactly.
    this.size =
      range.type === 'int'
        ? (BigInt(range.high) - BigInt(range.low)) / BigInt(this.#width) + 1n
        : BigInt(Math.round((range.high - range.low) / this.#width)) + 1n;
  }

  valueAt(step: number): number {
    return Number((this.#low + step * this.#width).toFixed(this.#decimals));
  }

  /** Every value of the range, from `low` up. */
  values(): number[] {
    return Array.from({ length: Number(this.size) }, (_, step) =>
      this.valueAt(step),
    );
  }

  /** The index of the step nearest to `value`, counted from `low`. */
  index(value: number): number {
    return Math.round((value - this.#low) / this.#width);
  }

  /** The value of the step nearest to `value`. */
  nearest(value: number): number {
    return this.valueAt(this.index(value));
  }
}

function inRange(range: Range, value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (range.type === 'int' && !Number.isInteger(value)) return false;
  if (!isStepped(range)) return value >= range.low && value <= range.high;
  const step = (value - range.low) / range.step;
  if (Math.abs(step - Math.round(step)) >= ON_STEP) return false;
  // The bounds are checked on the step the value snaps to, so a value within float error of the
  // first or last step is on it, as it is of any other step.
  const snapped = new Steps(range).nearest(value);
  return snapped >= range.low && snapped <= range.high;
}

const RANGE_KEYS = new Set(['type', 'low', 'high', 'step', 'log', 'source']);

function checkRange(name: string, range: Range): void {
  if (!isObject(range))
    throw new SearchSpaceError(
      `The factor "${name}" is neither a list of levels nor a range.`,
    );
  const refuse = (why: string) =>
    new SearchSpaceError(`The range of the factor "${name}" ${why}.`);
  for (const key of Object.keys(range))
    if (!RANGE_KEYS.has(key))
      throw refuse(
        `has the key "${key}"; a range has type, low, high, source, and a step or a log scale`,
      );
  const type: unknown = range.type;
  if (type !== 'int' && type !== 'float')
    throw refuse(`has the type ${label(type)}; a range is "int" or "float"`);
  if (!Number.isFinite(range.low) || !Number.isFinite(range.high))
    throw refuse(
      `goes from ${label(range.low)} to ${label(range.high)}; low and high are finite numbers`,
    );
  if (range.low >= range.high)
    throw refuse(`has low ${range.low}, which is not below high ${range.high}`);
  if (!Number.isFinite(range.high - range.low))
    throw refuse(
      `spans ${range.high - range.low} from ${range.low} to ${range.high}; the span is a finite number`,
    );
  if ('step' in range && 'log' in range)
    throw refuse('sets both a step and a log scale; it takes at most one');
  if ('log' in range) {
    const log: unknown = range.log;
    if (log !== true)
      throw refuse(`has log ${label(log)}; log is true when it is set`);
    if (range.low <= 0)
      throw refuse(
        `is on a log scale from ${range.low}; a log scale needs low above 0`,
      );
  }
  if (
    range.type === 'int' &&
    (!Number.isInteger(range.low) || !Number.isInteger(range.high))
  )
    throw refuse(
      `is "int" from ${range.low} to ${range.high}; an int range has whole-number bounds`,
    );
  if (isStepped(range)) {
    if (!Number.isFinite(range.step) || range.step <= 0)
      throw refuse(`has the step ${label(range.step)}; a step is above 0`);
    if (range.type === 'int' && !Number.isInteger(range.step))
      throw refuse(
        `is "int" with the step ${range.step}; an int range has a whole-number step`,
      );
    const steps = (range.high - range.low) / range.step;
    if (!Number.isFinite(steps))
      throw refuse(
        `has more steps of ${range.step} from ${range.low} to ${range.high} than a number can count`,
      );
    // A cited bound is never moved to the last step, as Optuna does: no source gave that value.
    if (Math.abs(steps - Math.round(steps)) >= ON_STEP)
      throw refuse(
        `spans ${range.high - range.low}, which is not a whole number of steps of ${range.step}`,
      );
    if (decimalsIn(range) > MAX_DECIMALS)
      throw refuse(`has more than ${MAX_DECIMALS} decimals`);
  }
  if (typeof range.source !== 'string' || range.source.trim() === '')
    throw refuse('has no source; each range names why it is in the space');
}

const LEVEL_KEYS = new Set(['value', 'source', 'factors']);

type Continuous = {
  readonly kind: 'continuous';
  readonly factor: string;
  readonly names: ReadonlySet<string>;
};

type CompiledFactor =
  | {
      readonly kind: 'finite';
      readonly node: FactorNode;
      readonly names: ReadonlySet<string>;
    }
  | Continuous;

type CompiledFactors =
  | {
      readonly kind: 'finite';
      readonly nodes: readonly FactorNode[];
      readonly size: bigint;
      readonly names: ReadonlySet<string>;
    }
  | Continuous;

const clash = (name: string) =>
  new SearchSpaceError(
    `The factor "${name}" can appear twice in one configuration; factors that appear together need distinct names, because a configuration's values are flat.`,
  );

// Compiles a list of factors that appear together in a configuration. Returns the number of
// configurations of the list and every factor name of the list and of its subtrees: two levels of
// one factor exclude each other, so their own factors may share a name; factors that can appear
// together may not (ADR 0002, status 2026-12-07). A continuous range anywhere leaves no finite tree,
// but the names are still collected so that every declaration error is found.
function compile(
  factors: Factors,
  ancestors: ReadonlySet<string>,
): CompiledFactors {
  const names = new Set<string>();
  const nodes: FactorNode[] = [];
  const continuous: string[] = [];
  for (const [name, factor] of Object.entries(factors)) {
    if (ancestors.has(name) || names.has(name)) throw clash(name);
    const compiled = compileFactor(name, factor, new Set([...ancestors, name]));
    for (const member of compiled.names) {
      if (names.has(member)) throw clash(member);
      names.add(member);
    }
    if (compiled.kind === 'finite') nodes.push(compiled.node);
    else continuous.push(compiled.factor);
  }
  const [first] = continuous;
  return first === undefined
    ? {
        kind: 'finite',
        nodes,
        names,
        size: nodes.reduce((product, factor) => product * factor.size, 1n),
      }
    : { kind: 'continuous', factor: first, names };
}

function compileFactor(
  name: string,
  factor: Factor,
  within: ReadonlySet<string>,
): CompiledFactor {
  if (isRange(factor)) {
    checkRange(name, factor);
    if (isContinuous(factor))
      return { kind: 'continuous', factor: name, names: new Set([name]) };
    const steps = new Steps(factor);
    return {
      kind: 'finite',
      node: {
        kind: 'steps',
        name,
        size: steps.size,
        valueAt: (step) => steps.valueAt(step),
      },
      names: new Set([name]),
    };
  }
  if (factor.length === 0)
    throw new SearchSpaceError(`The factor "${name}" has no level.`);
  const subtree = new Set([name]);
  const seen = new Set<string>();
  const levels: LevelNode[] = [];
  const continuous: string[] = [];
  for (const level of factor) {
    if (!isObject(level))
      throw new SearchSpaceError(
        `A level of the factor "${name}" is ${label(level)}; a level is an object with a value and a source.`,
      );
    if (!isScalar(level.value))
      throw new SearchSpaceError(
        `A level of the factor "${name}" has the value ${label(level.value)}; a value is a string, a boolean or a finite number.`,
      );
    for (const key of Object.keys(level))
      if (!LEVEL_KEYS.has(key))
        throw new SearchSpaceError(
          `The level ${label(level.value)} of the factor "${name}" has the key "${key}"; a level has value, source and factors.`,
        );
    const key = `${typeof level.value}:${String(level.value)}`;
    if (seen.has(key))
      throw new SearchSpaceError(
        `The factor "${name}" has two levels with the value ${label(level.value)}.`,
      );
    seen.add(key);
    if (typeof level.source !== 'string' || level.source.trim() === '')
      throw new SearchSpaceError(
        `The level ${label(level.value)} of the factor "${name}" has no source; each level names why it is in the space.`,
      );
    if (level.factors === undefined) {
      levels.push({ value: level.value, factors: [], size: 1n });
      continue;
    }
    const owned: unknown = level.factors;
    if (
      owned === null ||
      typeof owned !== 'object' ||
      Array.isArray(owned) ||
      Object.keys(owned).length === 0
    )
      throw new SearchSpaceError(
        `The level ${label(level.value)} of the factor "${name}" has factors that are not an object naming at least one factor; a level that owns none leaves factors out.`,
      );
    const children = compile(level.factors, within);
    for (const child of children.names) subtree.add(child);
    if (children.kind === 'finite')
      levels.push({
        value: level.value,
        factors: children.nodes,
        size: children.size,
      });
    else continuous.push(children.factor);
  }
  const [first] = continuous;
  return first === undefined
    ? {
        kind: 'finite',
        node: {
          kind: 'levels',
          name,
          levels,
          size: levels.reduce((sum, level) => sum + level.size, 0n),
        },
        names: subtree,
      }
    : { kind: 'continuous', factor: first, names: subtree };
}

// One place a factor name is declared, with the levels that must be chosen for it to exist.
type Declaration = {
  readonly name: string;
  readonly factor: Factor;
  readonly path: readonly {
    readonly levels: readonly [Level, ...Level[]];
    readonly index: number;
  }[];
};

function* declarationsIn(
  factors: Factors,
  path: Declaration['path'],
): Generator<Declaration> {
  for (const [name, factor] of Object.entries(factors)) {
    yield { name, factor, path };
    if (isRange(factor)) continue;
    for (const [index, level] of factor.entries())
      if (level.factors)
        yield* declarationsIn(level.factors, [
          ...path,
          { levels: factor, index },
        ]);
  }
}

// Two declarations appear together unless they sit under different levels of one factor.
function together(a: Declaration, b: Declaration): boolean {
  for (let depth = 0; depth < Math.min(a.path.length, b.path.length); depth++) {
    const [x, y] = [nth(a.path, depth), nth(b.path, depth)];
    if (x.levels !== y.levels) return true;
    if (x.index !== y.index) return false;
  }
  return true;
}

function someTogether(
  chosen: readonly Declaration[],
  rest: readonly (readonly Declaration[])[],
): boolean {
  const [candidates, ...others] = rest;
  if (candidates === undefined) return true;
  return candidates.some(
    (candidate) =>
      chosen.every((other) => together(other, candidate)) &&
      someTogether([...chosen, candidate], others),
  );
}

const BOUND_KEYS = new Set(['gt', 'gte', 'lt', 'lte']);

// Why `clause` cannot apply to `factor`, or undefined when it can. A ban read from data may give a
// factor no clause at all.
function clauseRefusal(
  factor: Factor,
  clause: Clause | undefined,
): string | undefined {
  if (!isObject(clause))
    return `gives ${label(clause)}; a clause is a list of values or a bound`;
  if (isList(clause)) {
    if (clause.length === 0) return 'gives an empty list';
    if (isRange(factor) && isContinuous(factor))
      return 'lists values of a continuous range, which holds no list of values; give a bound';
    for (const value of clause)
      if (
        isRange(factor)
          ? !inRange(factor, value)
          : !factor.some((level) => level.value === value)
      )
        return `lists ${label(value)}, which is not a value of the factor`;
    return undefined;
  }
  if (!isRange(factor))
    return 'gives a bound, which only a range takes; list its levels';
  const bounds = Object.entries(clause);
  if (bounds.length === 0) return 'gives a bound with no bound in it';
  for (const [key, bound] of bounds)
    if (!BOUND_KEYS.has(key) || !Number.isFinite(bound))
      return `gives the bound ${key} ${label(bound)}; a bound is gt, gte, lt or lte with a finite number`;
  if (!satisfiable(factor, clause))
    return `gives the bound ${JSON.stringify(clause)}, which no value of the range from ${factor.low} to ${factor.high} satisfies`;
  return undefined;
}

const aboveLowerBounds = (bound: Bound, value: number) =>
  (bound.gt === undefined || value > bound.gt) &&
  (bound.gte === undefined || value >= bound.gte);

const belowUpperBounds = (bound: Bound, value: number) =>
  (bound.lt === undefined || value < bound.lt) &&
  (bound.lte === undefined || value <= bound.lte);

function satisfiable(range: Range, bound: Bound): boolean {
  if (isContinuous(range)) {
    // An interval of reals is empty only when one of its lower edges is not below one of its upper edges.
    const lower = [
      { at: range.low, open: false },
      ...(bound.gt === undefined ? [] : [{ at: bound.gt, open: true }]),
      ...(bound.gte === undefined ? [] : [{ at: bound.gte, open: false }]),
    ];
    const upper = [
      { at: range.high, open: false },
      ...(bound.lt === undefined ? [] : [{ at: bound.lt, open: true }]),
      ...(bound.lte === undefined ? [] : [{ at: bound.lte, open: false }]),
    ];
    return lower.every((from) =>
      upper.every(
        (to) =>
          from.at < to.at || (from.at === to.at && !from.open && !to.open),
      ),
    );
  }
  // The values rise with the step, so the first one above the lower bounds is the only candidate;
  // it is found by bisection, as a range may hold billions of values.
  const steps = new Steps(range);
  let [first, last] = [0n, steps.size];
  while (first < last) {
    const middle = (first + last) / 2n;
    if (aboveLowerBounds(bound, steps.valueAt(Number(middle)))) last = middle;
    else first = middle + 1n;
  }
  return (
    first < steps.size && belowUpperBounds(bound, steps.valueAt(Number(first)))
  );
}

function checkBan(
  ban: Ban<Factors>,
  position: number,
  declarations: ReadonlyMap<string, readonly Declaration[]>,
): void {
  if (!isObject(ban))
    throw new SearchSpaceError(
      `A ban is ${label(ban)}; a ban is an object with when and source.`,
    );
  // Named by its position: its source is checked only once its when names the factors.
  if (!isObject(ban.when))
    throw new SearchSpaceError(
      `The ban at position ${position} has the when ${label(ban.when)}; when is an object of clauses.`,
    );
  const clauses = Object.entries(ban.when);
  if (typeof ban.source !== 'string' || ban.source.trim() === '')
    throw new SearchSpaceError(
      `The ban on ${quoted(clauses.map(([name]) => name))} has no source; each ban names why it is in the space.`,
    );
  const refuse = (why: string) =>
    new SearchSpaceError(`The ban "${ban.source}" ${why}.`);
  if (clauses.length === 0) throw refuse('names no factor');
  const choices = clauses.map(([name, clause]) => {
    const declared = declarations.get(name);
    if (declared === undefined)
      throw refuse(`names the factor "${name}", which the space does not have`);
    // A name declared under two levels of one factor may take the clause in either declaration.
    const refusals = declared.map(({ factor }) =>
      clauseRefusal(factor, clause),
    );
    const fitting = declared.filter(
      (_, index) => refusals[index] === undefined,
    );
    if (fitting.length === 0)
      throw refuse(`on the factor "${name}" ${nth(refusals, 0)}`);
    return fitting.map((declaration) => ({ declaration, clause }));
  });
  // A ban that lists only levels of a parent that do not own another factor it names can never match.
  const clauseOn = new Map<Factor, Clause | undefined>(
    choices
      .flat()
      .map(({ declaration, clause }) => [declaration.factor, clause]),
  );
  const reachable = ({ path }: Declaration) =>
    path.every(({ levels, index }) => {
      const clause = clauseOn.get(levels);
      return (
        clause === undefined ||
        !isList(clause) ||
        clause.includes(nth(levels, index).value)
      );
    });
  if (
    !someTogether(
      [],
      choices.map((fitting) =>
        fitting
          .map(({ declaration }) => declaration)
          .filter((declaration) => reachable(declaration)),
      ),
    )
  )
    throw refuse(
      `names ${quoted(clauses.map(([name]) => name))}, which never appear together in one configuration`,
    );
}

// The value a configuration holds for `value`: a finite range's nearest step, so 0.1 + 0.2 and the
// grid's 0.3 are one value.
const canonicalValue = (factor: Factor, value: unknown) =>
  isRange(factor) && !isContinuous(factor) && typeof value === 'number'
    ? new Steps(factor).nearest(value)
    : value;

function clauseMatches(
  factor: Factor,
  clause: Clause,
  value: unknown,
): boolean {
  if (isList(clause)) {
    return clause.some(
      (item) => canonicalValue(factor, item) === canonicalValue(factor, value),
    );
  }
  const canonical = canonicalValue(factor, value);
  return (
    typeof canonical === 'number' &&
    aboveLowerBounds(clause, canonical) &&
    belowUpperBounds(clause, canonical)
  );
}

/**
 * Whether a ban's `clause` on `factor` holds for `value`: the clause fits this declaration of the
 * factor and matches the value (ADR 0008). Not exported from the package.
 */
export function clauseHolds(
  factor: Factor,
  clause: Clause | undefined,
  value: unknown,
): boolean {
  // A name declared under two levels takes the clause only in the declarations it fits (ADR 0008).
  // The fit is checked after the match: most values match no clause, and a grid of 200k with two
  // bans took twice as long with the fit checked first.
  return (
    clause !== undefined &&
    clauseMatches(factor, clause, value) &&
    clauseRefusal(factor, clause) === undefined
  );
}

/** The declaration of each factor that exists under the levels `values` choose, in declaration order. Not exported from the package. */
export function chosen(
  factors: Factors,
  values: ReadonlyMap<string, unknown>,
  into: Map<string, Factor>,
): void {
  for (const [name, factor] of Object.entries(factors)) {
    into.set(name, factor);
    if (isRange(factor)) continue;
    const level = factor.find(
      (candidate) => candidate.value === values.get(name),
    );
    if (level?.factors) chosen(level.factors, values, into);
  }
}

type Tree =
  | {
      readonly kind: 'finite';
      readonly factors: readonly FactorNode[];
      readonly size: FiniteSize;
    }
  | { readonly kind: 'continuous'; readonly factor: string };

// The compiled tree of each space. Module-private, so designs count with the space's own sizes
// without the tree becoming public API.
const trees = new WeakMap<object, Tree>();

/** The compiled factors of a finite `space`, with the size of each factor and level. Not exported from the package. */
export function compiledTree<F extends Factors>(
  space: SearchSpace<F>,
): {
  readonly factors: readonly FactorNode[];
  readonly size: FiniteSize;
} {
  const tree = trees.get(space);
  if (!tree) throw new TypeError('Not a SearchSpace built by this package.');
  if (tree.kind === 'continuous')
    throw new SearchSpaceError(
      `The factor "${tree.factor}" is a continuous range, which has no grid; give it a step to put it in a grid.`,
    );
  return tree;
}

/** Why `values` are not a configuration of `space`, or undefined when they are. Not exported from the package. */
export function whyRefused<F extends Factors>(
  space: SearchSpace<F>,
  values: unknown,
): string | undefined {
  if (values === null || typeof values !== 'object')
    return `${label(values)} is not an object of factor values`;
  const entries = new Map<string, unknown>(Object.entries(values));
  const factors = new Map<string, Factor>();
  chosen(space.factors, entries, factors);
  for (const [name, factor] of factors) {
    if (!entries.has(name)) return `the factor "${name}" has no value`;
    const value = entries.get(name);
    if (isRange(factor) && !inRange(factor, value))
      return `${label(value)} is not a value of the range of the factor "${name}"`;
    if (!isRange(factor) && !factor.some((level) => level.value === value))
      return `${label(value)} is not a level of the factor "${name}"`;
  }
  for (const name of entries.keys())
    if (!factors.has(name))
      return `"${name}" is not a factor under the chosen levels`;
  const bans: readonly Ban<Factors>[] = space.bans;
  const ban = bans.find((candidate) =>
    Object.entries(candidate.when).every(([name, clause]) => {
      const factor = factors.get(name);
      return (
        factor !== undefined && clauseHolds(factor, clause, entries.get(name))
      );
    }),
  );
  return ban === undefined
    ? undefined
    : `they match the ban "${ban.source}" on ${quoted(Object.keys(ban.when))}`;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** All the configurations an experiment may try, declared as factors and their cited levels (ADRs 0001, 0006). */
export class SearchSpace<const F extends Factors> {
  /** The declaration, read-only; a change to the object passed in does not change the space. */
  readonly factors: F;
  /** The forbidden combinations, read-only (ADR 0008). */
  readonly bans: readonly Ban<F>[];
  /** How many configurations the space holds, computed from the declaration without listing them. */
  readonly size: Size;

  constructor(factors: F, options?: { readonly bans: readonly Ban<F>[] }) {
    if (!isObject(factors) || Object.keys(factors).length === 0)
      throw new SearchSpaceError(
        'A search space is declared as an object of at least one factor.',
      );
    const compiled = compile(factors, new Set());
    if (options !== undefined) {
      if (!isObject(options))
        throw new SearchSpaceError(
          `The options are ${label(options)}; options are an object with bans.`,
        );
      if (!Array.isArray(options.bans))
        throw new SearchSpaceError(
          `The bans are ${label(options.bans)}; bans are a list.`,
        );
    }
    try {
      this.factors = deepFreeze(structuredClone(factors));
      this.bans =
        options === undefined
          ? Object.freeze([])
          : deepFreeze(structuredClone(options.bans));
    } catch (error) {
      // Untyped input may hold a function or a symbol, which structuredClone cannot copy.
      if (error instanceof DOMException && error.name === 'DataCloneError')
        throw new SearchSpaceError(
          `The factors or the bans hold a value that cannot be copied: ${error.message}`,
        );
      throw error;
    }
    const declarations = Map.groupBy(
      declarationsIn(this.factors, []),
      (declaration) => declaration.name,
    );
    for (const [index, ban] of this.bans.entries())
      checkBan(ban, index + 1, declarations);
    if (compiled.kind === 'continuous') {
      this.size = { kind: 'infinite' };
      trees.set(this, compiled);
      return;
    }
    const size: FiniteSize = {
      kind: this.bans.length === 0 ? 'exact' : 'atMost',
      count: compiled.size,
    };
    this.size = size;
    trees.set(this, { kind: 'finite', factors: compiled.nodes, size });
  }

  /** Whether `values` choose a legal value of each factor that exists under the chosen levels, nothing else, and match no ban. */
  contains(values: unknown): values is Values<F> {
    return whyRefused(this, values) === undefined;
  }

  /** The configuration of `values`, such as a stored configuration to run again; a value on a step within float error takes the step's value. */
  configuration(values: Values<F>): Configuration<F> {
    const refusal = whyRefused(this, values);
    if (refusal !== undefined)
      throw new SearchSpaceError(
        `The values ${JSON.stringify(values)} are not a configuration of this space: ${refusal}.`,
      );
    const factors = new Map<string, Factor>();
    chosen(this.factors, new Map(Object.entries(values)), factors);
    const canonical = { ...values };
    for (const [name, value] of Object.entries(values)) {
      const factor = factors.get(name);
      if (factor !== undefined)
        Object.assign(canonical, { [name]: canonicalValue(factor, value) });
    }
    return new Configuration(canonical);
  }
}
