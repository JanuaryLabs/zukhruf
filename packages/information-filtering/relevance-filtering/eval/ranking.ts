import {
  AveragePrecision,
  QrelsCase,
  RankingComparer,
} from '@zukhruf/evals/ranking';

import type { Label } from './answer-key.ts';
import { runDesign } from './design.ts';
import type { EvalProfile } from './profiles.ts';
import type { StreamArticle } from './runs.ts';
import type { Corpus } from './slice.ts';
import { type Candidate, teach } from './teaching.ts';

export const RANKER = 'desc+kw';
export const RANKING_BASELINES = [
  'keywordNarrow',
  'keywordBroad',
  'newest',
] as const;
export type RankName = typeof RANKER | (typeof RANKING_BASELINES)[number];

// An object with one value for the ranker and each baseline.
export function byRank<T>(value: (name: RankName) => T): Record<RankName, T> {
  return {
    [RANKER]: value(RANKER),
    keywordNarrow: value('keywordNarrow'),
    keywordBroad: value('keywordBroad'),
    newest: value('newest'),
  };
}

// One ranking run of a profile: teaching from a pool with N shown articles
// of each kind, and the order of the stream by each list.
export type RankingUnit = {
  readonly taughtRelevant: number;
  readonly taughtNotRelevant: number;
  readonly scoredRelevant: number;
  readonly orders: Readonly<Record<RankName, readonly string[]>>;
  readonly ap: Readonly<Record<RankName, number>>;
};

// Teaches the profile from the pool, ranks the stream through the package,
// and scores the ranking and the baselines by average precision (round-10
// evaluate.py, unit_run).
export async function runRankingUnit(options: {
  readonly profile: EvalProfile;
  readonly pool: readonly Candidate[];
  readonly n: number;
  readonly stream: readonly [StreamArticle, ...StreamArticle[]];
  readonly corpus: Corpus;
  readonly descriptionVector: readonly number[];
}): Promise<RankingUnit> {
  const { stream } = options;
  const answers = teach(options.pool, options.n);
  const scores = await runDesign({
    keyword: options.profile.narrow,
    answers,
    corpus: options.corpus,
    descriptionVector: options.descriptionVector,
    stream,
  });
  const orders = byRank((name) => {
    if (name === RANKER) return scores.ranked();
    if (name === 'newest') return newestFirst(stream, () => false);
    return newestFirst(stream, (article) => article[narrowOrBroad(name)]);
  });
  const labels = new Map(stream.map(({ id, label }) => [id, label]));
  return {
    taughtRelevant: answers.relevant.length,
    taughtNotRelevant: answers.notRelevant.length,
    scoredRelevant: stream.filter(({ label }) => label === true).length,
    orders,
    ap: byRank((name) => averagePrecision(orders[name], labels)),
  };
}

function narrowOrBroad(name: 'keywordNarrow' | 'keywordBroad') {
  return name === 'keywordNarrow' ? 'narrow' : 'broad';
}

// A keyword list: the matches first, then the other articles; inside each
// group the newest first, and equal dates by id. With no match, the newest
// first.
export function newestFirst(
  stream: readonly StreamArticle[],
  match: (article: StreamArticle) => boolean,
): string[] {
  return stream
    .toSorted(
      (a, b) =>
        Number(match(b)) - Number(match(a)) ||
        b.publishedAt.getTime() - a.publishedAt.getTime() ||
        compareIds(a.id, b.id),
    )
    .map(({ id }) => id);
}

// The average precision of a ranking over its labelled articles, through
// AveragePrecision of @zukhruf/evals/ranking (trec_eval's map): the
// ambiguous articles are left out, an article drawn w times takes w ranks
// next to each other, and AP is the mean over the relevant articles of the
// precision at their rank. NaN with no relevant article, so a nanmean of the
// caller skips it.
export function averagePrecision(
  order: readonly string[],
  labels: ReadonlyMap<string, Label | undefined>,
  weights?: ReadonlyMap<string, number>,
): number {
  // Each copy is a document of its own: "<copy> <id>".
  const ranked: string[] = [];
  const qrels = new Map<string, number>();
  for (const id of order) {
    const label = labels.get(id);
    if (label === null) continue;
    for (let copy = 0; copy < (weights?.get(id) ?? 1); copy++) {
      const document = `${copy} ${id}`;
      ranked.push(document);
      if (label === true) qrels.set(document, 1);
    }
  }
  const ranking = new RankingComparer().compare(
    ranked,
    new QrelsCase({ expected: qrels, weight: 1 }),
  );
  return new AveragePrecision().score(ranking).quotient ?? Number.NaN;
}

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
