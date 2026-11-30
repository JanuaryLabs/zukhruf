import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

import { embeddingGemma2 } from '../../src/index.ts';
import { RetrievalProvider } from '../../src/promptfoo/index.ts';
import { task } from './task.ts';

const provider = createOpenAICompatible({
  name: 'llama.cpp',
  baseURL: 'http://127.0.0.1:8110/v1',
});

export default RetrievalProvider.of({
  task: task(),
  model: () =>
    embeddingGemma2.loadModel({
      model: provider.embeddingModel('google/embeddinggemma-2'),
      quantization: 'Q8_0',
    }),
});
