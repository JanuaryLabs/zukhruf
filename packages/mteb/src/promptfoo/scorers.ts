import { Precision, Recall, SampleAveraged, type Scorer } from '@zukhruf/evals';
import { AssertionModule, ScorerAssertion } from '@zukhruf/evals/promptfoo';
import {
  AveragePrecision,
  HitRate,
  NormalizedDcg,
  QrelsVarsCase,
  RankedMatches,
  type Ranking,
  RankingComparer,
  ReciprocalRank,
} from '@zukhruf/evals/ranking';

const ranking = {
  weight: 1,
  threshold: 0,
  comparer: new RankingComparer(),
  cases: new QrelsVarsCase(),
};

// The mean of the scores of the queries; a query with no relevant document
// scores 0.
const mean = (scorer: Scorer<Ranking>) =>
  new ScorerAssertion(new SampleAveraged(scorer, { whenEmpty: 0 }), ranking);

// MTEB's score keys of one query at MTEB's k values (AbsTaskRetrieval's
// kValues), in the order of MTEB's score dict.
const assertions = {
  ndcg_at_1: mean(new NormalizedDcg({ k: 1 })),
  ndcg_at_3: mean(new NormalizedDcg({ k: 3 })),
  ndcg_at_5: mean(new NormalizedDcg({ k: 5 })),
  ndcg_at_10: mean(new NormalizedDcg({ k: 10 })),
  ndcg_at_20: mean(new NormalizedDcg({ k: 20 })),
  ndcg_at_100: mean(new NormalizedDcg({ k: 100 })),
  ndcg_at_1000: mean(new NormalizedDcg({ k: 1000 })),
  map_at_1: mean(new AveragePrecision({ k: 1 })),
  map_at_3: mean(new AveragePrecision({ k: 3 })),
  map_at_5: mean(new AveragePrecision({ k: 5 })),
  map_at_10: mean(new AveragePrecision({ k: 10 })),
  map_at_20: mean(new AveragePrecision({ k: 20 })),
  map_at_100: mean(new AveragePrecision({ k: 100 })),
  map_at_1000: mean(new AveragePrecision({ k: 1000 })),
  recall_at_1: mean(new Recall(new RankedMatches({ k: 1 }))),
  recall_at_3: mean(new Recall(new RankedMatches({ k: 3 }))),
  recall_at_5: mean(new Recall(new RankedMatches({ k: 5 }))),
  recall_at_10: mean(new Recall(new RankedMatches({ k: 10 }))),
  recall_at_20: mean(new Recall(new RankedMatches({ k: 20 }))),
  recall_at_100: mean(new Recall(new RankedMatches({ k: 100 }))),
  recall_at_1000: mean(new Recall(new RankedMatches({ k: 1000 }))),
  precision_at_1: mean(new Precision(new RankedMatches({ k: 1 }))),
  precision_at_3: mean(new Precision(new RankedMatches({ k: 3 }))),
  precision_at_5: mean(new Precision(new RankedMatches({ k: 5 }))),
  precision_at_10: mean(new Precision(new RankedMatches({ k: 10 }))),
  precision_at_20: mean(new Precision(new RankedMatches({ k: 20 }))),
  precision_at_100: mean(new Precision(new RankedMatches({ k: 100 }))),
  precision_at_1000: mean(new Precision(new RankedMatches({ k: 1000 }))),
  hit_rate_at_1: mean(new HitRate({ k: 1 })),
  hit_rate_at_3: mean(new HitRate({ k: 3 })),
  hit_rate_at_5: mean(new HitRate({ k: 5 })),
  hit_rate_at_10: mean(new HitRate({ k: 10 })),
  hit_rate_at_20: mean(new HitRate({ k: 20 })),
  hit_rate_at_100: mean(new HitRate({ k: 100 })),
  hit_rate_at_1000: mean(new HitRate({ k: 1000 })),
  mrr_at_1: mean(new ReciprocalRank({ k: 1 })),
  mrr_at_3: mean(new ReciprocalRank({ k: 3 })),
  mrr_at_5: mean(new ReciprocalRank({ k: 5 })),
  mrr_at_10: mean(new ReciprocalRank({ k: 10 })),
  mrr_at_20: mean(new ReciprocalRank({ k: 20 })),
  mrr_at_100: mean(new ReciprocalRank({ k: 100 })),
  mrr_at_1000: mean(new ReciprocalRank({ k: 1000 })),
};

// The promptfoo assertions of MTEB's retrieval scores, from
// @zukhruf/evals/ranking. A promptfoo config's defaultTest.assert takes
// scorers.assert(...names).
export const scorers = new AssertionModule(import.meta.url, assertions);

export type RetrievalScoreName = keyof typeof assertions;

export const retrievalScoreNames: readonly RetrievalScoreName[] = Object.keys(
  assertions,
).filter((name): name is RetrievalScoreName => Object.hasOwn(assertions, name));

export default scorers.functions;
