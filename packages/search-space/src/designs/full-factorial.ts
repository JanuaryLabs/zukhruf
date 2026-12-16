// Every row of level indices of a flat full factorial over `counts`, the last factor fastest.
export const fullFactorial = (counts: readonly number[]): number[][] =>
  counts.reduce<number[][]>(
    (rows, count) =>
      rows.flatMap((row) =>
        Array.from({ length: count }, (_, level) => [...row, level]),
      ),
    [[]],
  );
