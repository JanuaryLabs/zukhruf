// The main score of each model of a promptfoo output file of
// promptfooconfig.ts, as MTEB writes it: node scores.ts <out.json>
import { readFile } from 'node:fs/promises';

import type { PromptfooResult } from '@zukhruf/evals/promptfoo';

import { MtebScores } from '../../src/promptfoo/index.ts';
import { task } from './task.ts';

const [file] = process.argv.slice(2);
if (file === undefined) throw new Error('node scores.ts <out.json>');
const output: {
  readonly results: {
    readonly results: readonly (PromptfooResult & {
      readonly provider: { readonly label: string };
    })[];
  };
} = JSON.parse(await readFile(file, 'utf8'));
const { results } = output.results;
const subject = task();
for (const label of new Set(results.map(({ provider }) => provider.label))) {
  const scores = MtebScores.from(
    results.filter(({ provider }) => provider.label === label),
    subject,
  );
  console.log(
    `${label.padEnd(28)} ${subject.metadata.name.padEnd(9)} ${String(scores['main_score']?.toFixed(5)).padStart(8)}`,
  );
}
