import { join } from 'node:path';
import { test } from 'node:test';

import {
  CosineAbstention,
  PreparedQuestion,
  loadWeights,
  modelDirectory,
} from '../index.ts';
import { assertClose } from '../testing/venn-golden.ts';
import { VENN_HEAD } from '../testing/venn-head.ts';
import golden from './fixtures/venn-1.json' with { type: 'json' };

// Venn's logits in float64 (fixtures/generate.py) and the package's differ
// by at most 3e-15 of max(1, |logit|) (measured 2026-11-14).
const TOLERANCE = 1e-12;

test('the venn-1 head, checked and read, gives the logits of Venn', async () => {
  const directory = await modelDirectory(VENN_HEAD);
  const head = CosineAbstention.fromWeights(
    await loadWeights(join(directory, 'universal.safetensors')),
  );

  for (const [index, case_] of golden.cases.entries()) {
    const { question, options, states, logits } = case_;
    const actual = new PreparedQuestion(
      head,
      Float32Array.from(question),
      options.map((option) => Float32Array.from(option)),
    ).logits(states.map((state) => Float32Array.from(state)));
    assertClose(actual, logits, `case ${index}`, TOLERANCE);
  }
});
