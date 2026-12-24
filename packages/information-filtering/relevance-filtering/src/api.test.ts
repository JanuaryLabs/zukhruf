import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Experimental_DecisionModel } from 'ai';

import * as api from './index.ts';
import {
  DecisionScorer,
  KeywordScorer,
  SimilarityScorer,
  type Vectors,
} from './index.ts';

describe('the API', () => {
  test('makes illegal inputs fail the type check: answers that were not parsed, no keyword for cold start, a stream that can repeat an id, and a score that cannot be stopped', () => {
    // A function that is never called: the type checker reads it.
    const illegal = (vectors: Vectors, model: Experimental_DecisionModel) => [
      // @ts-expect-error cold start needs at least one keyword (#3383).
      new KeywordScorer({ vectors, descriptionVector: [1, 0], keywords: [] }),
      new DecisionScorer({ model, description: 'Chips.' }).score(
        // @ts-expect-error a stream is a map by id, so no id repeats (#3383).
        [{ id: 'a', publishedAt: new Date(Date.UTC(2026, 0, 1)), text: 'A' }],
        { signal: new AbortController().signal },
      ),
      // @ts-expect-error a score takes a signal, so a host can stop it (#3430).
      new DecisionScorer({ model, description: 'Chips.' }).score(new Map()),
    ];
    // Answers that were not parsed can hold no yes (#3383): false does not
    // compile when the scorer takes them.
    const takes: {
      readonly unparsedAnswers: [
        Map<string, { relevant: boolean; text: string }>,
      ] extends [ConstructorParameters<typeof SimilarityScorer>[0]['answers']]
        ? true
        : false;
    } = { unparsedAnswers: false };
    assert.equal(typeof illegal, 'function');
    assert.deepEqual(takes, { unparsedAnswers: false });
  });

  test('has no profile and none of the errors that the types now rule out', () => {
    assert.deepEqual(
      ['Profile', 'ConflictingAnswerError', 'NoEvidenceError'].filter(
        (name) => name in api,
      ),
      [],
    );
  });
});
