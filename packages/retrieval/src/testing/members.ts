/** The id and the score of each member of a head under an `InnerHits` that gives hits. */
export const members = (
  head:
    | {
        readonly innerHits: {
          readonly hits: readonly {
            readonly passage: { readonly id: string };
            readonly score: number;
          }[];
        };
      }
    | undefined,
) => head?.innerHits.hits.map(({ passage, score }) => [passage.id, score]);
