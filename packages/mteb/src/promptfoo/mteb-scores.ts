import { Totals } from '@zukhruf/evals';
import {
  type PromptfooResult,
  PromptfooSamples,
} from '@zukhruf/evals/promptfoo';
import { QrelsVarsCase } from '@zukhruf/evals/ranking';

import type { AbsTaskRetrieval } from '../abstasks/retrieval.ts';
import { evaluateAbstention } from '../evaluators/retrieval-metrics.ts';
import { retrievalScoreNames } from './scorers.ts';

// The score of each document that the provider ranked for one query.
type Scores = ReadonlyMap<string, number>;

// MTEB's score dict of one subset of a retrieval task, from the rows of the
// promptfoo run of that subset (the results of promptfoo's output, or the
// rows of an afterAll extension) whose tests retrievalTests gave, whose
// provider is RetrievalProvider and whose assertions are scorers:
// - each named score of scorers at the task's kValues, by its MTEB key: the
//   mean over the tests (Totals: CPython's sum / len), not rounded; MTEB
//   rounds the means of ndcg, map, recall, precision and hit_rate to 5
//   digits, so round them when shown;
// - accuracy, recall_at_1 as MTEB reports it for multichoice tasks;
// - nauc_<score>_<max|std|diff1> for ndcg, map, recall, precision and mrr:
//   MTEB's nAUC over the tests, from the confidence of each query (the
//   maximum, the standard deviation and the margin of the two best of the
//   scores the provider answered) against its named score;
// - main_score, the score that the task's metadata names.
// promptfoo's own metrics.namedScores are sums over the tests, not these
// means.
export class MtebScores {
  static from(
    rows: readonly PromptfooResult[],
    task: AbsTaskRetrieval,
  ): Readonly<Record<string, number>> {
    const samples = [
      ...new PromptfooSamples(rows, {
        test: (result) => String(result.vars['queryId']),
        cases: new QrelsVarsCase(),
        answer: scoresOf,
        // The scores read no response model.
        responseModel: () => undefined,
      }),
    ];
    const totals = new Totals();
    for (const { scorecard, weight } of samples) totals.add(scorecard, weight);
    // MTEB scores a task at its k values only.
    const names = retrievalScoreNames.filter((name) =>
      task.kValues.includes(Number(name.slice(name.lastIndexOf('_') + 1))),
    );
    const means = Object.fromEntries(
      names.map((name) => [name, totals.get(name).value]),
    );
    // A failed call ranked no document.
    const run = new Map(
      samples.map((sample) => [
        JSON.stringify([sample.test, sample.epoch]),
        sample.answer ?? new Map<string, number>(),
      ]),
    );
    const scoresByName = Object.fromEntries(
      names
        .filter((name) => !name.startsWith('hit_rate_'))
        .map((name) => [
          name,
          samples.map((sample) => {
            const ratio = sample.scorecard.ratios.get(name);
            if (ratio === undefined)
              throw new RangeError(
                `Test ${sample.test} has no named score ${name}`,
              );
            return ratio.value;
          }),
        ]),
    );
    const naucs = evaluateAbstention(run, scoresByName);
    const scores: Record<string, number> = {
      ...means,
      accuracy: totals.get('recall_at_1').value,
      ...Object.fromEntries(
        Object.entries(naucs).map(([key, value]) => [key.toLowerCase(), value]),
      ),
    };
    const { mainScore } = task.metadata;
    const mainValue = scores[mainScore];
    if (mainValue === undefined) throw new Error(`KeyError: '${mainScore}'`);
    return { ...scores, main_score: mainValue };
  }
}

// The answer of RetrievalProvider: JSON [{ id, score }].
function scoresOf(output: unknown): Scores {
  const value: unknown =
    typeof output === 'string' ? JSON.parse(output) : output;
  if (
    !Array.isArray(value) ||
    !value.every(
      (entry: unknown) =>
        typeof entry === 'object' &&
        entry !== null &&
        'id' in entry &&
        typeof entry.id === 'string' &&
        'score' in entry &&
        typeof entry.score === 'number',
    )
  )
    throw new TypeError(
      `The answer of RetrievalProvider is JSON [{ id, score }], not ${JSON.stringify(output)}`,
    );
  return new Map(
    value.map((entry: { id: string; score: number }) => [
      entry.id,
      entry.score,
    ]),
  );
}
