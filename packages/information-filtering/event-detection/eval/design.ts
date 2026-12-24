import { z } from 'zod';

import type { Design } from '../src/index.ts';

const term = z.strictObject({
  weight: z.number(),
  mean: z.number(),
  sd: z.number(),
});

// The Design of the package (src/design.ts) as a JSON file of the eval holds
// it. The runner writes a design again, so a field that is not here is an
// error.
export const design = z.strictObject({
  name: z.string(),
  planSha256: z.string(),
  embeddingModel: z.string(),
  lead: z.strictObject({
    sentences: z.number(),
    minWords: z.number(),
    minLetterRatio: z.number(),
    maxUrlShare: z.number(),
    urlPattern: z.string(),
    clean: z
      .strictObject({ templateReports: z.number().nullable() })
      .exactOptional(),
  }),
  vectorText: z.string(),
  shortlistSize: z.number(),
  windowDays: z.number(),
  threshold: z.number(),
  pairScore: z.strictObject({
    intercept: z.number(),
    similarity: term,
    agreeingNumbers: term,
    disagreeingNumbers: term,
    samePublisher: term,
    samePublisherSimilarity: term.exactOptional(),
  }),
}) satisfies z.ZodType<Design>;
