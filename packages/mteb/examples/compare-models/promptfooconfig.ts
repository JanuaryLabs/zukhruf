// Compares EmbeddingGemma 2 and Qwen3-Embedding-0.6B on MTEB's tasks ArguAna
// and SCIDOCS, one promptfoo eval for each task:
//
//   MTEB_TASK=ArguAna npx promptfoo eval -c examples/compare-models/promptfooconfig.ts -o arguana.json
//   node examples/compare-models/scores.ts arguana.json
//
// Two llama.cpp servers serve the Q8_0 weights of the models:
//
//   llama-server -m embeddinggemma-2-Q8_0.gguf --port 8110 \
//     -c 8192 -b 8192 -ub 8192 --embedding
//   llama-server -m Qwen3-Embedding-0.6B-Q8_0.gguf --port 8111 \
//     -c 8192 -b 8192 -ub 8192 --embedding --pooling last
import { retrievalScoreNames, scorers } from '../../src/promptfoo/index.ts';

export default {
  prompts: ['{{query}}'],
  providers: [
    { id: 'file://embeddinggemma.ts', label: 'google/embeddinggemma-2' },
    { id: 'file://qwen3.ts', label: 'Qwen/Qwen3-Embedding-0.6B' },
  ],
  defaultTest: { assert: scorers.assert(...retrievalScoreNames) },
  tests: 'file://tests.ts',
};
