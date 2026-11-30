/** The ids of the passages of a result, in its order. */
export const ids = (
  results: readonly { readonly passage: { readonly id: string } }[],
) => results.map(({ passage }) => passage.id);
