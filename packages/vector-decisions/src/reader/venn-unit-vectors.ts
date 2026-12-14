import type { EmbeddingModelMiddleware } from 'ai';

import { float32Norm } from '../unit-vectors/float32-norm.ts';

// The smallest norm that Venn divides by (venn/reader.py unit).
const NORM_EPSILON = 1e-12;

// Gives the vectors of the model as Venn's DecisionService.embed gives them
// (venn/server.py:135): each one normalized in float64 and rounded to float16,
// as Venn stores it (venn/server.py:275), then divided by its norm in float32
// (venn/server.py:163). embeddingValidationMiddleware of
// @zukhruf/model-middleware checks the vectors of the model before them.
export function vennUnitVectors(): EmbeddingModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapEmbed: async ({ doEmbed }) => {
      const result = await doEmbed();
      return { ...result, embeddings: result.embeddings.map(unitVector) };
    },
  };
}

function unitVector(vector: readonly number[]): number[] {
  const norm64 = Math.max(Math.hypot(...vector), NORM_EPSILON);
  const float16 = vector.map((value) => Math.f16round(value / norm64));
  const norm = Math.max(float32Norm(float16), NORM_EPSILON);
  return float16.map((value) => Math.fround(value / norm));
}
