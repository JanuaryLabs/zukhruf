import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

import { qwen3Embedding0B6 } from '../../src/index.ts';
import { RetrievalProvider } from '../../src/promptfoo/index.ts';
import { task } from './task.ts';

const provider = createOpenAICompatible({
  name: 'llama.cpp',
  baseURL: 'http://127.0.0.1:8111/v1',
});

export default RetrievalProvider.of({
  task: task(),
  model: () =>
    qwen3Embedding0B6.loadModel({
      model: provider.embeddingModel('Qwen/Qwen3-Embedding-0.6B'),
      quantization: 'Q8_0',
    }),
});
