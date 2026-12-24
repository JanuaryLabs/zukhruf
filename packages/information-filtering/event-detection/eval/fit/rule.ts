import { z } from 'zod';

import { PAIR_FEATURES, type PairFeature } from '../../src/pair-score.ts';
import { design } from '../design.ts';

const candidate = z.object({
  name: z.string(),
  // The design without its plan, its threshold and its weights, which the
  // fit gives.
  recipe: design.omit({ planSha256: true, threshold: true, pairScore: true }),
  thresholds: z.array(z.number()),
  // The terms of the pair score that the fit gives weights. Without it, the
  // four terms of design 3152b (FOUR_FEATURES).
  features: z.array(z.enum(PAIR_FEATURES)).exactOptional(),
});
export type Candidate = z.infer<typeof candidate>;

export const FOUR_FEATURES: readonly PairFeature[] = [
  'similarity',
  'agreeingNumbers',
  'disagreeingNumbers',
  'samePublisher',
];

const foldRule = z.object({
  family: z.string(),
  sets: z.array(z.string()),
  // time: contiguous time folds of whole gold events. topic: folds by the
  // rank of the ECB+ topic number, mod count. none: all reports in one fold.
  split: z.enum(['time', 'topic', 'none']),
  count: z.number(),
});
export type FoldRule = z.infer<typeof foldRule>;

// The parts of a selection rule (eval/rounds/<round>/selection-rule.json)
// that the fitter runs. The other parts are prose for the reader.
export const selectionRule = z.object({
  data: z.object({
    training: z.array(z.string()),
    regression: z.array(z.string()),
  }),
  folds: z.array(foldRule),
  // Each candidate gets its own fitted weights and threshold.
  candidates: z.array(candidate),
  // The scoreboard entry that E3 compares with on the regression sets.
  reference: z.object({ design: z.string() }),
  // E2: on the family, the nested-CV score of a candidate must be greater
  // than that of the reference design as it is, or than the nested-CV score
  // of the named candidate.
  e2: z.object({
    family: z.string(),
    against: z.union([
      z.literal('reference'),
      z.object({ candidate: z.string() }),
    ]),
  }),
  // Without a choice, the one candidate is chosen when it is eligible. With
  // one, the eligible challenger with the best objective is chosen only when
  // the paired bootstrap interval of (challenger - incumbent) on the nested-CV
  // objective is entirely above 0. Otherwise no candidate is chosen.
  choice: z
    .object({ incumbent: z.string(), challengers: z.array(z.string()) })
    .exactOptional(),
});
