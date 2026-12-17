import {
  type Article,
  type Keyword,
  KeywordScorer,
  type Scores,
  SimilarityScorer,
  TaughtAnswers,
} from '../src/index.ts';
import type { Corpus } from './slice.ts';
import type { Answers } from './teaching.ts';

// The frozen design (freeze/plan.json, desc|binormal+kw) through the API of
// the package: the similarity scorer learns from the reader's answers and
// keyword, and a profile with no yes answer starts with the keyword scorer.
// The stream and the answers keep their order, which the binormal fit's sums
// follow to the last bit.
export function runDesign(options: {
  readonly keyword: Keyword;
  readonly answers: Answers;
  readonly corpus: Corpus;
  readonly descriptionVector: readonly number[];
  readonly stream: readonly (Article & { readonly id: string })[];
}): Promise<Scores> {
  const { corpus, descriptionVector } = options;
  const { vectors } = corpus;
  const answer = (relevant: boolean) => (id: string) =>
    [id, { relevant, text: corpus.text(id) }] as const;
  const taught = TaughtAnswers.parse(
    new Map([
      ...options.answers.relevant.map(answer(true)),
      ...options.answers.notRelevant.map(answer(false)),
    ]),
  );
  const scorer =
    taught === undefined
      ? new KeywordScorer({
          vectors,
          descriptionVector,
          keywords: [options.keyword],
        })
      : new SimilarityScorer({
          vectors,
          descriptionVector,
          answers: taught,
          keywords: [options.keyword],
        });
  return scorer.score(
    new Map(
      options.stream.map(({ id, publishedAt, text }) => [
        id,
        { publishedAt, text },
      ]),
    ),
    { signal: new AbortController().signal },
  );
}
