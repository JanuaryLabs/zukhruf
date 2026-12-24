import { nth } from '../nth.ts';
import {
  type Ban,
  type Clause,
  type Configuration,
  type Factor,
  type Factors,
  type Scalar,
  type SearchSpace,
  SearchSpaceError,
  chosen,
  clauseHolds,
} from '../space.ts';
import { type Slot, branches } from './branches.ts';
import { fullFactorial } from './full-factorial.ts';
import type { Random } from './sample.ts';

/** What `screening` takes (ADR 0013). */
export type ScreeningOptions = {
  /** The source of every random choice of the search; the same seed gives the same design. */
  readonly random: Random;
  /** The run size of a flat space: a multiple of the least common multiple of the level counts, at least 1 + Σ(levels − 1). */
  readonly runs?: number;
};

// Xu (2002) recommends 100 random starts of each column (Lekivetz 2006, p. 45).
const RESTARTS = 100;
// Whole designs searched at a run size that can hold an orthogonal array, and the row pairs their
// interchange sweeps may compare, before the best is kept; measured in ADR 0013's build note.
const DESIGNS = 100;
const PAIRS = 50_000_000;
// The D-optimal pick under bans (ADR 0013, 2026-12-17): the starts and the exchanges of each, as
// AlgDesign optFederov's nRepeats and maxIteration; the least gain in det(XᵀX) an exchange makes;
// and the most candidate rows it picks from, beyond which they are drawn.
const STARTS = 5;
const EXCHANGES = 100;
const GAIN = 1e-6;
const CANDIDATES = 4_096;
// The most levels the estimability walk of one component places in its grid before it refuses the
// component as too many factors tied together by bans (ADR 0013, 2026-12-17 amendment).
const WALK = 2 ** 16;

// The row pairs the interchange sweeps of a search have compared: its work, counted the same on
// every machine, so the same seed gives the same design.
type Work = { pairs: number };

// The entries of the typed arrays of the loops below, which keep each index inside its array. One
// function for each kind of array, and the error built apart, so that V8 sees one kind in each and
// inlines them: one function for both kinds took up to 1.8 times as long (measured 2026-12-24).
const outside = (length: number, index: number) =>
  new RangeError(`The index ${index} is outside ${length} entries.`);

function int32(entries: Int32Array, index: number): number {
  const entry = entries[index];
  if (entry === undefined) throw outside(entries.length, index);
  return entry;
}

function bigint(entries: readonly bigint[], index: number): bigint {
  const entry = entries[index];
  if (entry === undefined) throw outside(entries.length, index);
  return entry;
}

function float64(entries: Float64Array, index: number): number {
  const entry = entries[index];
  if (entry === undefined) throw outside(entries.length, index);
  return entry;
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
const lcm = (a: number, b: number) => (a / gcd(a, b)) * b;
const roundUp = (value: number, step: number) => Math.ceil(value / step) * step;

// A ban inside a branch: its source, and for each free column it names, in column order, the levels
// of that column its clause holds for.
type ColumnBan = {
  readonly source: string;
  readonly clauses: readonly {
    readonly column: number;
    readonly holds: readonly boolean[];
  }[];
};

// A ban inside a component: for each column it names, the place of that column in the component and
// the levels of it the clause holds for, in place order.
type PlacedBan = readonly {
  readonly place: number;
  readonly holds: readonly boolean[];
}[];

// Whether `levels`, placed up to the place of the last clause of each of `bans`, match one of them.
const matched = (bans: readonly PlacedBan[], levels: readonly number[]) =>
  bans.some((clauses) =>
    clauses.every(({ place, holds }) => holds[nth(levels, place)]),
  );

// The sum-coded rows of a component, reduced to an echelon form by exact fraction-free elimination
// on bigints, so no float tolerance decides the rank: each row added is reduced by the rows before
// it, in order, and kept when anything is left.
class Echelon {
  readonly #rows: bigint[][] = [];
  readonly #pivots: number[] = [];

  get rank(): number {
    return this.#rows.length;
  }

  // Whether `row` raised the rank: it is outside the span of the rows added before it.
  add(row: readonly number[]): boolean {
    let reduced = row.map(BigInt);
    for (const [index, kept] of this.#rows.entries()) {
      const pivot = nth(this.#pivots, index);
      const factor = nth(reduced, pivot);
      if (factor === 0n) continue;
      const head = nth(kept, pivot);
      reduced = reduced.map(
        (entry, at) => entry * head - factor * nth(kept, at),
      );
    }
    const pivot = reduced.findIndex((entry) => entry !== 0n);
    if (pivot === -1) return false;
    const divisor = reduced.reduce(
      (common, entry) => gcdBig(common, entry < 0n ? -entry : entry),
      0n,
    );
    this.#rows.push(reduced.map((entry) => entry / divisor));
    this.#pivots.push(pivot);
    return true;
  }
}

const gcdBig = (a: bigint, b: bigint): bigint =>
  b === 0n ? a : gcdBig(b, a % b);

// The levels a walk has placed in a component's grid, and whether it stopped at WALK of them.
type Budget = { placed: number; cut: boolean };

/**
 * The rows of a grid over `counts` that no ban matches, in grid order (the last column fastest), or in
 * its reverse when `step` is −1, depth first: a branch of the grid is left as soon as a ban of `ends`
 * (the bans whose last column is at each place) matches its levels so far, so the grid is never held.
 * `fixed` holds one place at one level. Each level placed counts against `budget`, and the walk stops
 * once it has placed WALK.
 */
function* walk(
  counts: readonly number[],
  ends: readonly (readonly PlacedBan[])[],
  budget: Budget,
  step: 1 | -1 = 1,
  fixed?: readonly [place: number, level: number],
): Generator<number[], void, undefined> {
  // The level before the first of each place, and the level after its last, in the walk's order.
  const before = counts.map((count, place) =>
    place === fixed?.[0] ? fixed[1] - step : step === 1 ? -1 : count,
  );
  const after = counts.map((count, place) =>
    place === fixed?.[0] ? fixed[1] + step : step === 1 ? count : -1,
  );
  const levels = [...before];
  const last = counts.length - 1;
  let place = 0;
  while (place >= 0) {
    const level = nth(levels, place) + step;
    levels[place] = level;
    if (level === after[place]) {
      levels[place] = nth(before, place);
      place--;
    } else if (++budget.placed > WALK) {
      budget.cut = true;
      return;
    } else if (!matched(nth(ends, place), levels)) {
      if (place < last) place++;
      else yield [...levels];
    }
  }
}

/**
 * Columns that share a ban, joined, with their bans; a column that no ban names is a component of its
 * own. Its rank is found from rows of its own grid that no ban matches, by `walk`: first the first and
 * the last row in grid order with each level of each column, which reach full rank under most bans
 * (measured), then, only when they do not, every row in grid order until full rank or the end of the
 * grid. All its walks of the rank together place at most WALK levels.
 */
class Component {
  readonly columns: readonly number[];
  readonly counts: readonly number[];
  readonly bans: readonly ColumnBan[];
  // The sum-coded main-effect parameters of the component: its intercept and Σ(L − 1).
  readonly parameters: number;
  // The allowed rows, in the order walked, that raised the rank of the rows walked before them.
  readonly basis: (readonly number[])[] = [];
  // ends[place]: the bans whose last column is at that place.
  readonly #ends: readonly (readonly PlacedBan[])[];
  readonly #echelon = new Echelon();
  readonly #budget: Budget = { placed: 0, cut: false };

  constructor(
    columns: readonly number[],
    counts: readonly number[],
    bans: readonly ColumnBan[],
  ) {
    this.columns = columns;
    this.counts = columns.map((column) => nth(counts, column));
    this.bans = bans;
    this.parameters = minimumRuns(this.counts);
    const ends = columns.map((): PlacedBan[] => []);
    for (const { clauses } of bans)
      nth(ends, columns.indexOf(nth(clauses, clauses.length - 1).column)).push(
        clauses.map(({ column, holds }) => ({
          place: columns.indexOf(column),
          holds,
        })),
      );
    this.#ends = ends;
  }

  get rank(): number {
    return this.#echelon.rank;
  }

  // Whether the walks stopped at WALK levels placed.
  get cut(): boolean {
    return this.#budget.cut;
  }

  // Walks until the rows walked reach the rank of the parameters, the grid ends or the walks are cut.
  estimate(): void {
    for (const step of [1, -1] as const)
      for (const [place, count] of this.counts.entries())
        for (let level = 0; level < count; level++) {
          if (this.rank === this.parameters) return;
          const first = walk(this.counts, this.#ends, this.#budget, step, [
            place,
            level,
          ]).next();
          if (!first.done) this.#add(first.value);
        }
    for (const row of walk(this.counts, this.#ends, this.#budget)) {
      if (this.rank === this.parameters) return;
      this.#add(row);
    }
  }

  // Every allowed row, when there are at most `limit` and a walk of its own reaches the end of the grid.
  listed(limit: number): readonly (readonly number[])[] | undefined {
    const budget: Budget = { placed: 0, cut: false };
    const rows: number[][] = [];
    for (const row of walk(this.counts, this.#ends, budget)) {
      if (rows.length === limit) return undefined;
      rows.push(row);
    }
    return budget.cut ? undefined : rows;
  }

  /**
   * Up to `count` allowed rows drawn with `random` by rejection, one column at a time: each level is
   * drawn among those that complete no ban with the levels before it, and a row with a column whose
   * every level completes a ban is drawn again, at most `count` times in all.
   */
  drawn(random: Random, count: number): (readonly number[])[] {
    const rows: number[][] = [];
    for (let rejected = 0; rows.length < count && rejected < count;) {
      const levels: number[] = [];
      for (const [place, size] of this.counts.entries()) {
        const open = Array.from({ length: size }, (_, level) => level).filter(
          (level) => !matched(nth(this.#ends, place), [...levels, level]),
        );
        if (open.length === 0) break;
        levels.push(nth(open, nth(random.integers(0, open.length, 1), 0)));
      }
      if (levels.length === this.counts.length) rows.push(levels);
      else rejected++;
    }
    return rows;
  }

  // The factors of the component whose main effects the rows walked leave inestimable: those whose
  // columns, left out, lower the rank by less than their L − 1 parameters.
  inestimable(): number[] {
    const rows = this.basis.map((levels) => coded(levels, this.counts));
    let first = 1;
    return this.columns.filter((_, place) => {
      const width = nth(this.counts, place) - 1;
      const without = new Echelon();
      for (const row of rows) without.add(row.toSpliced(first, width));
      first += width;
      return this.rank - without.rank < width;
    });
  }

  #add(row: readonly number[]): void {
    if (this.#echelon.add(coded(row, this.counts))) this.basis.push(row);
  }
}

// The run size of a branch: the smallest multiple of every pair's product of level counts that holds
// the main effects, the condition an orthogonal array needs (DoE.base oa_feasible); when that is more
// than twice the main effects, the smallest balanced multiple, for a nearly orthogonal array.
function runSize(counts: readonly number[]): number {
  const effects = minimumRuns(counts);
  let orthogonal = 1;
  for (const [index, first] of counts.entries())
    for (const second of counts.slice(index + 1))
      orthogonal = lcm(orthogonal, first * second);
  const size = roundUp(effects, orthogonal);
  return size <= 2 * effects ? size : roundUp(effects, balancedStep(counts));
}

// 1 + Σ(Lᵢ − 1): the intercept and the main-effect parameters of the sum-coded model.
const minimumRuns = (counts: readonly number[]) =>
  counts.reduce((sum, count) => sum + count - 1, 1);

const balancedStep = (counts: readonly number[]) => counts.reduce(lcm, 1);

// Xu's lower bound of J2 for balanced columns of `counts` in `n` rows; J2 reaches it exactly when the
// columns are an orthogonal array of strength 2 (Lekivetz 2006, eqs 2.7-2.9, weights 1). Exported for
// its test only.
export function lowerBound(n: number, counts: readonly number[]): number {
  const sum = counts.reduce((total, count) => total + n / count, 0);
  const squares = counts.reduce(
    (total, count) => total + (count - 1) * (n / count) ** 2,
    0,
  );
  return (sum * sum + squares - n * counts.length ** 2) / 2;
}

// The sum-coded model row of `levels`, one for each of `counts`: an intercept, then for each column
// of L levels, L − 1 entries of +1 for that level, −1 for the last level and 0 otherwise.
function coded(levels: readonly number[], counts: readonly number[]): number[] {
  const row = [1];
  for (const [index, count] of counts.entries())
    for (let level = 0; level < count - 1; level++)
      row.push(
        levels[index] === level ? 1 : levels[index] === count - 1 ? -1 : 0,
      );
  return row;
}

// The rank of an integer matrix by Bareiss's fraction-free elimination on bigints, which is exact,
// so no float tolerance decides it; a column with no pivot left is passed over.
function rank(matrix: bigint[][]): number {
  const width = matrix[0]?.length ?? 0;
  let found = 0;
  let previous = 1n;
  for (let column = 0; column < width && found < matrix.length; column++) {
    let row = found;
    while (row < matrix.length && nth(matrix, row)[column] === 0n) row++;
    if (row === matrix.length) continue;
    [matrix[found], matrix[row]] = [nth(matrix, row), nth(matrix, found)];
    const top = nth(matrix, found);
    const head = bigint(top, column);
    for (let below = found + 1; below < matrix.length; below++) {
      const current = nth(matrix, below);
      const factor = bigint(current, column);
      for (let other = column + 1; other < width; other++)
        current[other] =
          (head * bigint(current, other) - factor * bigint(top, other)) /
          previous;
      current[column] = 0n;
    }
    previous = head;
    found++;
  }
  return found;
}

// Whether the sum-coded model matrix of `columns` has full column rank.
function fullRank(
  columns: readonly Int32Array[],
  counts: readonly number[],
): boolean {
  const n = nth(columns, 0).length;
  const width = minimumRuns(counts);
  if (width > n) return false;
  const matrix = Array.from({ length: n }, (_, row) => {
    const levels: number[] = [];
    for (const column of columns) levels.push(int32(column, row));
    return coded(levels, counts).map(BigInt);
  });
  return rank(matrix) === width;
}

/**
 * The columns of a balanced array of `n` rows over `counts` (in decreasing order) and their J2, each
 * column searched by Xu's (2002) column-wise interchange that lowers (badness, J2); undefined when a
 * column finds no restart with no banned row and a full-rank model matrix.
 */
function search(
  n: number,
  counts: readonly number[],
  bans: readonly ColumnBan[],
  random: Random,
  work: Work,
): { readonly columns: Int32Array[]; readonly j2: number } | undefined {
  // matches[i·n + j]: in how many placed columns rows i and j hold the same level (Xu's δᵢⱼ).
  const matches = new Int32Array(n * n);
  const columns: Int32Array[] = [];
  for (const [placed, levels] of counts.entries()) {
    const placing = counts.slice(0, placed + 1);
    const bound = lowerBound(n, placing);
    // banned[row·levels + level]: 1 when that level in this column completes a ban in that row.
    const banned = new Int32Array(n * levels);
    for (const { clauses } of bans) {
      const last = nth(clauses, clauses.length - 1);
      if (last.column !== placed) continue;
      for (let row = 0; row < n; row++)
        if (
          clauses.every(
            ({ column, holds }) =>
              column === placed || holds[int32(nth(columns, column), row)],
          )
        )
          for (const [level, holds] of last.holds.entries())
            if (holds) banned[row * levels + level] = 1;
    }
    const acceptable = (column: Int32Array) =>
      column.every((level, row) => banned[row * levels + level] === 0) &&
      fullRank([...columns, column], placing);
    const per = n / levels;
    // Xu fixes the first two columns: 0…0 1…1 …, then 0 1 … repeated. A ban names two columns at
    // least (one alone leaves its factor inestimable), so the first column is always acceptable.
    const fixed =
      placed === 0
        ? Int32Array.from({ length: n }, (_, row) => Math.floor(row / per))
        : placed === 1
          ? Int32Array.from({ length: n }, (_, row) => row % levels)
          : undefined;
    const column =
      fixed !== undefined && acceptable(fixed)
        ? fixed
        : bestColumn(
            n,
            levels,
            placed,
            matches,
            banned,
            bound,
            random,
            acceptable,
            work,
          );
    if (column === undefined) return undefined;
    columns.push(column);
    for (let row = 0; row < n; row++)
      for (let other = 0; other < n; other++)
        if (column[row] === column[other]) {
          const pair = row * n + other;
          matches[pair] = int32(matches, pair) + 1;
        }
  }
  let j2 = 0;
  for (let row = 0; row < n; row++)
    for (let other = row + 1; other < n; other++)
      j2 += int32(matches, row * n + other) ** 2;
  return { columns, j2 };
}

// Whether `n` rows can hold an orthogonal array of strength 2 over `counts`: each pair's product of
// level counts divides `n` (DoE.base oa_feasible).
const holdsOrthogonal = (n: number, counts: readonly number[]) =>
  counts.every((first, index) =>
    counts.slice(index + 1).every((second) => n % (first * second) === 0),
  );

// The design of lowest J2 of whole designs of `n` rows searched afresh (Xu 2002; Lekivetz 2006,
// p. 45): up to DESIGNS of them, while they have compared fewer than PAIRS row pairs, and only when
// `n` can hold an orthogonal array; the search stops at the first that reaches the lower bound of
// J2, an orthogonal array. Undefined when the first design fails, so bans that leave no balanced
// array go to the D-optimal pick after one design.
function best(
  n: number,
  counts: readonly number[],
  bans: readonly ColumnBan[],
  random: Random,
): Int32Array[] | undefined {
  const bound = lowerBound(n, counts);
  const work: Work = { pairs: 0 };
  const designs = holdsOrthogonal(n, counts) ? DESIGNS : 1;
  let kept = search(n, counts, bans, random, work);
  for (
    let design = 1;
    kept !== undefined &&
    kept.j2 > bound &&
    design < designs &&
    work.pairs < PAIRS;
    design++
  ) {
    const next = search(n, counts, bans, random, work);
    if (next !== undefined && next.j2 < kept.j2) kept = next;
  }
  return kept?.columns;
}

// The best of RESTARTS random balanced columns, each improved by Xu's interchange, that `acceptable`
// takes; the search stops at the first that reaches the lower bound.
function bestColumn(
  n: number,
  levels: number,
  placed: number,
  matches: Int32Array,
  banned: Int32Array,
  bound: number,
  random: Random,
  acceptable: (column: Int32Array) => boolean,
  work: Work,
): Int32Array | undefined {
  let best: { column: Int32Array; j2: number } | undefined;
  for (let restart = 0; restart < RESTARTS; restart++) {
    const column = Int32Array.from(
      random.permutation(n),
      (row) => row % levels,
    );
    const j2 = interchange(
      n,
      levels,
      placed,
      matches,
      banned,
      bound,
      column,
      work,
    );
    if (j2 === undefined) continue;
    if ((best === undefined || j2 < best.j2) && acceptable(column))
      best = { column, j2 };
    if (best !== undefined && best.j2 <= bound) break;
  }
  return best?.column;
}

/**
 * Swaps two levels of `column` while a swap lowers (badness, J2) in that order (SAS MktEx's badness
 * first, then Xu's J2), each time the swap that lowers it most. Returns J2, or undefined when a
 * banned row is left.
 */
function interchange(
  n: number,
  levels: number,
  placed: number,
  matches: Int32Array,
  banned: Int32Array,
  bound: number,
  column: Int32Array,
  work: Work,
): number | undefined {
  // sums[row·levels + level]: Σ δ(row, j) over the rows j that hold `level` in this column.
  const sums = new Int32Array(n * levels);
  let j2 = 0;
  let badness = 0;
  work.pairs += (n * (n - 1)) / 2;
  for (let row = 0; row < n; row++) {
    const own = int32(column, row);
    badness += int32(banned, row * levels + own);
    for (let other = 0; other < n; other++) {
      const level = int32(column, other);
      const matched = int32(matches, row * n + other);
      const held = row * levels + level;
      sums[held] = int32(sums, held) + matched;
      if (other > row) {
        const delta = matched + (own === level ? 1 : 0);
        j2 += delta * delta;
      }
    }
  }
  while (badness > 0 || j2 > bound) {
    work.pairs += (n * (n - 1)) / 2;
    let [first, second, fewer, lower] = [-1, -1, 0, 0];
    for (let a = 0; a < n; a++) {
      const x = int32(column, a);
      const [bannedNow, sumNow] = [
        int32(banned, a * levels + x),
        int32(sums, a * levels + x),
      ];
      for (let b = a + 1; b < n; b++) {
        const y = int32(column, b);
        if (x === y) continue;
        const banRelief =
          bannedNow +
          int32(banned, b * levels + y) -
          int32(banned, a * levels + y) -
          int32(banned, b * levels + x);
        // Xu's reduction Δ(a, b) = 2 Σ_{j≠a,b} (δc_aj − δc_bj)(δ_aj − δ_bj), from the level sums.
        const relief =
          2 *
          (sumNow -
            int32(sums, b * levels + x) -
            int32(sums, a * levels + y) +
            int32(sums, b * levels + y) +
            2 * int32(matches, a * n + b) -
            2 * placed);
        if (banRelief > fewer || (banRelief === fewer && relief > lower))
          [first, second, fewer, lower] = [a, b, banRelief, relief];
      }
    }
    if (first === -1) break;
    const [x, y] = [int32(column, first), int32(column, second)];
    for (let row = 0; row < n; row++) {
      const shift =
        int32(matches, row * n + second) - int32(matches, row * n + first);
      const [held, freed] = [row * levels + x, row * levels + y];
      sums[held] = int32(sums, held) + shift;
      sums[freed] = int32(sums, freed) - shift;
    }
    [column[first], column[second]] = [y, x];
    badness -= fewer;
    j2 -= lower;
  }
  return badness === 0 ? j2 : undefined;
}

// The columns of `counts` joined by union-find when a ban names them together, each a component with
// its bans.
function components(
  counts: readonly number[],
  bans: readonly ColumnBan[],
): Component[] {
  const parent = counts.map((_, column) => column);
  const root = (column: number) => {
    let top = column;
    while (parent[top] !== top) top = nth(parent, top);
    return top;
  };
  for (const { clauses } of bans)
    for (const { column } of clauses)
      parent[root(column)] = root(nth(clauses, 0).column);
  const groups = Map.groupBy(counts.keys(), root);
  return [...groups.values()].map(
    (columns) =>
      new Component(
        columns,
        counts,
        bans.filter((ban) => columns.includes(nth(ban.clauses, 0).column)),
      ),
  );
}

const named = (indices: readonly number[], names: readonly string[]) =>
  indices
    .toSorted((a, b) => a - b)
    .map((index) => `"${nth(names, index)}"`)
    .join(', ');

const banList = (bans: readonly ColumnBan[]) =>
  bans.map(({ source }) => `"${source}"`).join(', ');

/**
 * Throws a SearchSpaceError when the bans leave a main effect inestimable, as AlgDesign stops with
 * "Singular design." and JMP asks to remove the term: the rank of the model on the rows the bans
 * allow, the most any design of them reaches at any run size, is 1 + Σ(rank of each component's
 * sum-coded rows − 1), short of 1 + Σ(L − 1) when a component's rank is short. It names the factors
 * whose own columns add less than their L − 1 to the rank, and the bans that name them. Each
 * component has walked its grid to full rank or to its end; one cut short throws before.
 */
function checkEstimable(
  parts: readonly Component[],
  counts: readonly number[],
  order: readonly number[],
  names: readonly string[],
): void {
  const short = parts.filter((part) => part.rank < part.parameters);
  if (short.length === 0) return;
  const columns = new Set(short.flatMap((part) => part.inestimable()));
  const touching = short.flatMap((part) =>
    part.bans.filter((ban) =>
      ban.clauses.some(({ column }) => columns.has(column)),
    ),
  );
  const bans = `${touching.length === 1 ? 'The ban' : 'The bans'} ${banList(touching)} ${touching.length === 1 ? 'leaves' : 'leave'}`;
  const factors = named(
    [...columns].map((column) => nth(order, column)),
    names,
  );
  const found = parts.reduce((sum, part) => sum + part.rank - 1, 1);
  throw new SearchSpaceError(
    `${bans} the main effects of ${factors} inestimable: only ${found} of the ${minimumRuns(counts)} parameters can be estimated on the rows they allow, at any run size.`,
  );
}

// The rows a D-optimal pick takes from: every row the bans allow when there are at most CANDIDATES,
// else a base row, the base row changed in one component at a time to each other row of that
// component's basis, which together hold the model's rank, and up to CANDIDATES rows drawn with
// `random`, each an allowed row of each component.
function candidates(
  counts: readonly number[],
  parts: readonly Component[],
  random: Random,
): number[][] {
  const row = (choice: readonly (readonly number[])[]) => {
    const levels = new Array<number>(counts.length);
    for (const [index, part] of parts.entries())
      for (const [place, column] of part.columns.entries())
        levels[column] = nth(nth(choice, index), place);
    return levels;
  };
  const lists = parts.map((part) => part.listed(CANDIDATES));
  const sizes = lists.map((list) => list?.length ?? Infinity);
  if (sizes.reduce((product, size) => product * size, 1) <= CANDIDATES)
    return fullFactorial(sizes).map((choice) =>
      row(choice.map((index, part) => nth(nth(lists, part), index))),
    );
  const base = parts.map((part) => nth(part.basis, 0));
  const changed = parts.flatMap((part, index) =>
    part.basis.slice(1).map((other) => row(base.with(index, other))),
  );
  const draws = parts.map((part, index) => {
    const list = lists[index];
    return list === undefined
      ? part.drawn(random, CANDIDATES)
      : random.integers(0, list.length, CANDIDATES).map((at) => nth(list, at));
  });
  const drawn = Array.from(
    { length: Math.min(...draws.map((draw) => draw.length)) },
    (_, draw) => row(draws.map((rows) => nth(rows, draw))),
  );
  return [row(base), ...changed, ...drawn];
}

// The sum-coded rows a D-optimal pick takes from, row after row, `width` entries each.
type Model = {
  readonly values: Float64Array;
  readonly count: number;
  readonly width: number;
};

// The inverse of a nonsingular `width` × `width` matrix by Gauss-Jordan elimination with partial
// pivoting, and the logarithm of its determinant.
function inverted(
  matrix: Float64Array,
  width: number,
): { readonly inverse: Float64Array; readonly logDeterminant: number } {
  const span = 2 * width;
  const rows = new Float64Array(width * span);
  for (let row = 0; row < width; row++) {
    rows.set(matrix.subarray(row * width, (row + 1) * width), row * span);
    rows[row * span + width + row] = 1;
  }
  let logDeterminant = 0;
  for (let column = 0; column < width; column++) {
    let pivot = column;
    for (let row = column + 1; row < width; row++)
      if (
        Math.abs(float64(rows, row * span + column)) >
        Math.abs(float64(rows, pivot * span + column))
      )
        pivot = row;
    if (pivot !== column)
      for (let index = 0; index < span; index++)
        [rows[column * span + index], rows[pivot * span + index]] = [
          float64(rows, pivot * span + index),
          float64(rows, column * span + index),
        ];
    const head = float64(rows, column * span + column);
    logDeterminant += Math.log(Math.abs(head));
    for (let index = 0; index < span; index++)
      rows[column * span + index] = float64(rows, column * span + index) / head;
    for (let row = 0; row < width; row++) {
      const factor = float64(rows, row * span + column);
      if (row === column || factor === 0) continue;
      for (let index = 0; index < span; index++)
        rows[row * span + index] =
          float64(rows, row * span + index) -
          factor * float64(rows, column * span + index);
    }
  }
  const inverse = new Float64Array(width * width);
  for (let row = 0; row < width; row++)
    inverse.set(
      rows.subarray(row * span + width, (row + 1) * span),
      row * width,
    );
  return { inverse, logDeterminant };
}

// XᵀX of the rows `design` picks from `x`.
function information(x: Model, design: readonly number[]): Float64Array {
  const { values, width } = x;
  const sums = new Float64Array(width * width);
  for (const index of design)
    for (let a = 0; a < width; a++) {
      const entry = float64(values, index * width + a);
      if (entry !== 0)
        for (let b = 0; b < width; b++)
          sums[a * width + b] =
            float64(sums, a * width + b) +
            entry * float64(values, index * width + b);
    }
  return sums;
}

// AlgDesign optFederov's nullify start: p rows of `x`, the first drawn with `random`, each next the
// row longest outside the span of those before it (Gram-Schmidt), then n − p rows drawn.
function start(x: Model, n: number, random: Random): number[] {
  const { count, width } = x;
  const residual = Float64Array.from(x.values);
  const unit = new Float64Array(width);
  const design: number[] = [];
  let next = nth(random.integers(0, count, 1), 0);
  while (design.length < width) {
    design.push(next);
    let norm = 0;
    for (let a = 0; a < width; a++)
      norm += float64(residual, next * width + a) ** 2;
    for (let a = 0; a < width; a++)
      unit[a] = float64(residual, next * width + a) / Math.sqrt(norm);
    let longest = -1;
    for (let row = 0; row < count; row++) {
      let along = 0;
      for (let a = 0; a < width; a++)
        along += float64(unit, a) * float64(residual, row * width + a);
      let length = 0;
      for (let a = 0; a < width; a++) {
        const left =
          float64(residual, row * width + a) - along * float64(unit, a);
        residual[row * width + a] = left;
        length += left ** 2;
      }
      if (length > longest) [next, longest] = [row, length];
    }
  }
  return [...design, ...random.integers(0, count, n - width)];
}

// Fedorov's exchange (AlgDesign optFederov): while some swap of a design row i for a candidate j
// multiplies det(XᵀX) by more than 1 + GAIN, make the swap that multiplies it most, up to EXCHANGES
// swaps; the factor is (1 + d(j))(1 − d(i)) + d(i, j)², with d(a, b) = aᵀ(XᵀX)⁻¹b.
function exchange(
  x: Model,
  design: number[],
): { readonly design: number[]; readonly logDeterminant: number } {
  const { values, count, width } = x;
  // toward[j·width + a] = (M⁻¹ x_j)ₐ, and spread[j] = d(j, j).
  const toward = new Float64Array(count * width);
  const spread = new Float64Array(count);
  for (let round = 0; round < EXCHANGES; round++) {
    const { inverse } = inverted(information(x, design), width);
    spread.fill(0);
    for (let row = 0; row < count; row++)
      for (let a = 0; a < width; a++) {
        let sum = 0;
        for (let b = 0; b < width; b++)
          sum +=
            float64(inverse, a * width + b) * float64(values, row * width + b);
        toward[row * width + a] = sum;
        spread[row] =
          float64(spread, row) + sum * float64(values, row * width + a);
      }
    let [out, into, gain] = [-1, -1, 1 + GAIN];
    for (const [place, index] of design.entries()) {
      const own = float64(spread, index);
      for (let candidate = 0; candidate < count; candidate++) {
        let cross = 0;
        for (let a = 0; a < width; a++)
          cross +=
            float64(toward, index * width + a) *
            float64(values, candidate * width + a);
        const factor =
          (1 + float64(spread, candidate)) * (1 - own) + cross * cross;
        if (factor > gain) [out, into, gain] = [place, candidate, factor];
      }
    }
    if (out === -1) break;
    design[out] = into;
  }
  return {
    design,
    logDeterminant: inverted(information(x, design), width).logDeterminant,
  };
}

// `n` of `rows` that maximise det(XᵀX) of their sum-coded model matrix over `counts`: the design of
// largest determinant of STARTS exchanges, each from its own nullify start.
function optimal(
  n: number,
  counts: readonly number[],
  rows: readonly (readonly number[])[],
  random: Random,
): (readonly number[])[] {
  const width = minimumRuns(counts);
  const x: Model = {
    values: Float64Array.from(rows.flatMap((levels) => coded(levels, counts))),
    count: rows.length,
    width,
  };
  let kept = exchange(x, start(x, n, random));
  for (let attempt = 1; attempt < STARTS; attempt++) {
    const next = exchange(x, start(x, n, random));
    if (next.logDeterminant > kept.logDeterminant) kept = next;
  }
  return kept.design.map((index) => nth(rows, index));
}

// The levels a free slot screens: a factor's levels, or a range's low and high.
const screened = (slot: Exclude<Slot, { kind: 'fixed' }>): readonly Scalar[] =>
  slot.kind === 'levels' ? slot.values : [slot.range.low, slot.range.high];

function screenBranch<F extends Factors>(
  space: SearchSpace<F>,
  branch: readonly Slot[],
  random: Random,
  runs: number | undefined,
): Configuration<F>[] {
  const free = branch.flatMap((slot) =>
    slot.kind === 'fixed' ? [] : [{ name: slot.name, values: screened(slot) }],
  );
  const fixed = new Map(
    branch.flatMap((slot) =>
      slot.kind === 'fixed' ? [[slot.name, slot.value] as const] : [],
    ),
  );
  const configuration = (row: readonly number[]) => {
    const values: Record<string, Scalar> = {};
    let column = 0;
    for (const slot of branch)
      values[slot.name] =
        slot.kind === 'fixed'
          ? slot.value
          : nth(nth(free, column).values, nth(row, column++));
    return values;
  };
  // Columns in decreasing level count (Lekivetz 2006, p. 52); a stable sort keeps declaration order.
  const order = free
    .map((_, index) => index)
    .sort((a, b) => nth(free, b).values.length - nth(free, a).values.length);
  const position = new Map(
    order.map((index, column) => [nth(free, index).name, column]),
  );
  const counts = order.map((index) => nth(free, index).values.length);
  const declared = new Map<string, Factor>();
  chosen(space.factors, fixed, declared);
  const bans: ColumnBan[] = [];
  const declaredBans: readonly Ban<Factors>[] = space.bans;
  for (const ban of declaredBans) {
    const clauses = [];
    let applies = true;
    const when: [string, Clause | undefined][] = Object.entries(ban.when);
    for (const [name, clause] of when) {
      const factor = declared.get(name);
      const column = position.get(name);
      if (factor === undefined) applies = false;
      else if (column === undefined)
        applies = clauseHolds(factor, clause, fixed.get(name));
      else {
        const holds = nth(free, nth(order, column)).values.map((value) =>
          clauseHolds(factor, clause, value),
        );
        applies = holds.includes(true);
        clauses.push({ column, holds });
      }
      if (!applies) break;
    }
    if (!applies) continue;
    // A ban on fixed factors alone forbids the whole branch.
    if (clauses.length === 0) return [];
    bans.push({
      source: ban.source,
      clauses: clauses.sort((a, b) => a.column - b.column),
    });
  }
  const parts = components(counts, bans);
  for (const part of parts) part.estimate();
  // Bans that forbid every row of a component forbid the whole branch, as a ban on fixed factors does.
  if (parts.some((part) => part.rank === 0 && !part.cut)) return [];
  const tied = parts.find((part) => part.cut);
  if (tied !== undefined)
    throw new SearchSpaceError(
      `Too many factors are tied together by bans to check that their main effects can be estimated: the bans ${banList(tied.bans)} join ${named(
        tied.columns.map((column) => nth(order, column)),
        free.map((slot) => slot.name),
      )}, and ${WALK.toLocaleString('en-US')} levels placed in a walk of their grid reached ${tied.rank} of their ${tied.parameters} parameters.`,
    );
  checkEstimable(
    parts,
    counts,
    order,
    free.map((slot) => slot.name),
  );
  return rows(
    counts,
    order,
    parts,
    bans,
    random,
    runs ?? runSize(counts),
  ).flatMap((row) => {
    const levels: number[] = [];
    for (const [column, index] of order.entries())
      levels[index] = nth(row, column);
    const values = configuration(levels);
    return space.contains(values) ? [space.configuration(values)] : [];
  });
}

// The `n` rows of a branch's design, in level indices of its columns in search `order`: the
// balanced array of the search when it finds one with no banned row and full rank, in array order;
// else the D-optimal pick of `n` rows the bans allow, in grid order.
function rows(
  counts: readonly number[],
  order: readonly number[],
  parts: readonly Component[],
  bans: readonly ColumnBan[],
  random: Random,
  n: number,
): (readonly number[])[] {
  const columns = best(n, counts, bans, random);
  if (columns !== undefined)
    return Array.from({ length: n }, (_, row) =>
      columns.map((column) => int32(column, row)),
    );
  const declaration = order.map((_, index) => order.indexOf(index));
  return optimal(n, counts, candidates(counts, parts, random), random).sort(
    (a, b) => {
      const column = declaration.find((other) => a[other] !== b[other]);
      return column === undefined ? 0 : nth(a, column) - nth(b, column);
    },
  );
}

/**
 * A main-effects screening design (ADR 0013): in each branch, a balanced array in which each pair of
 * factors is crossed as evenly as the run size allows, an orthogonal array of strength 2 when the
 * search reaches one, found by Xu's (2002) J2 column-wise interchange, searched again until it is
 * one or a bounded work is spent, the best kept. A range screens its `low` and `high`. No row
 * matches a ban, and the sum-coded main-effects model of each branch has full rank. The run size
 * never grows: when bans leave no balanced array at it, the design is the D-optimal pick of that
 * many rows the bans allow (Fedorov's exchange), and when bans leave a main effect inestimable at
 * any run size, it throws a SearchSpaceError. Branches come in grid order, then rows in array order.
 */
export function screening<const F extends Factors>(
  space: SearchSpace<F>,
  options: ScreeningOptions,
): Configuration<F>[] {
  const { random, runs } = options;
  const split = branches(space.factors, 'owners');
  if (runs !== undefined) {
    if (split.length > 1)
      throw new RangeError(
        `runs sets the run size of a flat space; this space has ${split.length} branches, each with its own run size.`,
      );
    const counts = nth(split, 0).flatMap((slot) =>
      slot.kind === 'fixed' ? [] : [screened(slot).length],
    );
    const step = balancedStep(counts);
    const effects = minimumRuns(counts);
    if (!Number.isInteger(runs) || runs % step !== 0 || runs < effects)
      throw new RangeError(
        `runs is a multiple of ${step}, the least common multiple of the level counts, and at least ${effects}, the main-effect parameters; not ${runs}.`,
      );
  }
  return split.flatMap((branch) => screenBranch(space, branch, random, runs));
}
