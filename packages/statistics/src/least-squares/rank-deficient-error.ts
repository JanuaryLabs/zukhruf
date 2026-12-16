// The columns of x are not linearly independent, so least squares has no one
// solution. Each dependent column is a linear combination of the columns
// before it, numbered from 0, so a caller can name what the data cannot
// separate, as R's alias() names the aliased terms of lm.
export class RankDeficientError extends RangeError {
  override readonly name = 'RankDeficientError';
  readonly rank: number;
  readonly dependentColumns: readonly number[];

  constructor(rank: number, dependentColumns: readonly number[]) {
    super(
      dependentColumns.length === 1
        ? `x has rank ${rank}, not ${rank + 1}: column ${dependentColumns.join()} is a linear combination of the columns before it`
        : `x has rank ${rank}, not ${rank + dependentColumns.length}: columns ${dependentColumns.join(', ')} are linear combinations of the columns before them`,
    );
    this.rank = rank;
    this.dependentColumns = dependentColumns;
  }
}
