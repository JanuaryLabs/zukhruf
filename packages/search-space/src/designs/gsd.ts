/*
 * Ported from pyDOE3 1.6.2 pyDOE3/doe_gsd.py; ADR 0011.
 *
 * doe_gsd.py: Copyright (C) 2018 - Rickard Sjoegren
 *
 * pyDOE3 LICENSE:
 *
 * Copyright (c) 2014, Abraham D. Lee
 * Copyright (c) 2018, Rickard Sjögren & Daniel Svensson
 * Copyright (c) 2023, Rémi Lafage
 * All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without modification,
 * are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice,
 * this list of conditions and the following disclaimer.
 *
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 * this list of conditions and the following disclaimer in the documentation
 * and/or other materials provided with the distribution.
 *
 * 3. Neither the name of the copyright holder nor the names of its contributors
 * may be used to endorse or promote products derived from this software without
 * specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO,
 * THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
 * PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS
 * BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY,
 * OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
 * SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
 * INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
 * CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
 * ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF
 * THE POSSIBILITY OF SUCH DAMAGE.
 */

/** pyDOE3 cannot build a complementary design: the reduction is too large for the level counts. */
export class ReductionTooLargeError extends Error {
  override name = 'ReductionTooLargeError';
  constructor() {
    super('reduction too large compared to factor levels');
  }
}

/**
 * A Generalized Subset Design (Surowiec et al., Analytical Chemistry 2017):
 * `n` complementary designs, each a list of rows of 0-based level indices,
 * one index per factor. pyDOE3 returns one matrix when `n` is 1; this port
 * always returns the list. As in pyDOE3, an `n` above `reduction` gives
 * `reduction` designs.
 */
export function gsd(
  levels: readonly number[],
  reduction: number,
  n = 1,
): number[][][] {
  for (const count of levels)
    if (!Number.isInteger(count))
      throw new RangeError(
        `levels holds whole numbers, not ${count} (in [${levels.join(', ')}]).`,
      );
  if (!Number.isInteger(reduction) || reduction <= 1)
    throw new RangeError(
      `reduction is a whole number larger than 1, not ${reduction}.`,
    );
  if (!Number.isInteger(n) || n <= 0)
    throw new RangeError(`n is a whole number of at least 1, not ${n}.`);

  const orthogonalArrays = makeOrthogonalArrays(reduction, levels.length);

  // pyDOE3 builds every complementary design before it keeps the first n, so a
  // failure in any of them fails the call.
  const designs = orthogonalArrays.map((array) => {
    const design = mapPartitionsToDesign(levels, reduction, array);
    if (design.length === 0) throw new ReductionTooLargeError();
    return design;
  });
  return designs.slice(0, n);
}

/**
 * Augments the cyclic latin square of order `symbols` to `columns` columns,
 * one orthogonal array per row of the square. Row i of the square is
 * 0..symbols-1 rolled left by i, so its j-th entry picks array (i + j) % symbols.
 */
function makeOrthogonalArrays(symbols: number, columns: number): number[][][] {
  let arrays = Array.from({ length: symbols }, (_, symbol) => [[symbol]]);

  for (let width = 1; width < columns; width++) {
    const previous = arrays;
    arrays = previous.map((_, i) =>
      [...previous.slice(i), ...previous.slice(0, i)].flatMap(
        (other, constant) => other.map((row) => [constant, ...row]),
      ),
    );
  }

  return arrays;
}

/** Maps each row of the orthogonal array to the product of its partitions' level sets, as 0-based levels. */
function mapPartitionsToDesign(
  levels: readonly number[],
  parts: number,
  orthogonalArray: number[][],
): number[][] {
  // A loop, not Math.max(...symbols): the array can hold more symbols than the call stack has room for (#8832).
  let low = Infinity;
  let high = -Infinity;
  for (const row of orthogonalArray)
    for (const symbol of row) {
      if (symbol < low) low = symbol;
      if (symbol > high) high = symbol;
    }
  if (parts !== high + 1 || low !== 0)
    throw new Error(
      'Orthogonal array indexing does not match partition structure',
    );

  const design: number[][] = [];
  for (const row of orthogonalArray) {
    const sets = levels.map((count, factor) =>
      partitionLevels(count, parts, row[factor] ?? 0),
    );
    if (sets.some((set) => set.length === 0)) continue;
    for (const combination of product(sets))
      design.push(combination.map((level) => level - 1));
  }
  return design;
}

/** The cartesian product in itertools.product order: the last set varies fastest. */
function product(sets: number[][]): number[][] {
  return sets.reduce<number[][]>(
    (combinations, set) =>
      combinations.flatMap((prefix) => set.map((value) => [...prefix, value])),
    [[]],
  );
}

/** Balanced partitioning of a factor: 0-based partition p holds its 1-based levels p + 1, p + 1 + parts, p + 1 + 2 * parts, … up to `count`. */
function partitionLevels(
  count: number,
  parts: number,
  partition: number,
): number[] {
  const part: number[] = [];
  for (let level = 0; level < count; level++) {
    const index = partition + 1 + level * parts;
    if (index <= count) part.push(index);
  }
  return part;
}
