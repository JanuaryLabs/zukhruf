/** Whether each value is greater than the one before it. */
export const strictlyIncreases = (values: readonly bigint[]) =>
  values.every((value, index) => {
    const previous = values[index - 1];
    return previous === undefined || value > previous;
  });
