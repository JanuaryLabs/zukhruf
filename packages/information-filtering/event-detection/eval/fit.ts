import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { DAY_MS } from '../src/day.ts';
import type { Design } from '../src/index.ts';
import { readMetadata, readSet, sha256 } from './answer-key.ts';
import { changeOfMainScore } from './bootstrap.ts';
import { EmbeddingModels } from './embedding-model.ts';
import { Corpus } from './feed.ts';
import { analysedAsFed } from './fit/analysed.ts';
import { type Evaluation, evaluate } from './fit/candidate.ts';
import { LoadedSets } from './fit/folds.ts';
import { selectionRule } from './fit/rule.ts';
import { crossValidatedChange } from './fit/selection.ts';
import { type FilledStream, Stream } from './fit/stream.ts';
import { mainScore } from './metrics/metrics.ts';
import { lookUp } from './present.ts';
import { type Role, decide } from './roles.ts';
import { partitions, score } from './score.ts';
import { ScoreboardFile } from './scoreboard.ts';
import { textSources } from './texts/sources.ts';

// Builds the designs of a research round from its selection rule and the
// training sets alone, with the detector of the package, and applies the
// choice of the rule (README.md, "Fit a design").
const USAGE = `Usage: nx run event-detection:fit -- <round>

  round   The folder eval/rounds/<round>. The fit reads its selection-rule.json
          and writes its plan.json.

Environment:
  EVAL_EMBEDDING_URL_<MODEL>  The OpenAI-compatible base URL of the llama.cpp
                              server of each embedding model of the rule.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { help: { type: 'boolean', default: false } },
});
const [round] = positionals;
if (values.help || round === undefined || positionals.length > 1) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}
const started = performance.now();
const sources = textSources(process.env);
const folder = join(import.meta.dirname, 'rounds', round);
const ruleBytes = readFileSync(join(folder, 'selection-rule.json'));
const rule = selectionRule.parse(JSON.parse(ruleBytes.toString('utf8')));
const entry = new ScoreboardFile()
  .read()
  .entries.find((candidate) => candidate.design === rule.reference.design);
if (entry === undefined)
  throw new Error(`The scoreboard has no design ${rule.reference.design}.`);
const reference = entry.pin.design;

// Each embedding model of the rule, checked before the fit starts.
const models = new EmbeddingModels(process.env);
for (const design of [
  ...rule.candidates.map((candidate) => candidate.recipe),
  reference,
])
  await models.model(design);

const training = await load(rule.data.training, 'training');
const regression = await load(rule.data.regression, 'regression');
const folds = training.folds(rule.folds);
// The events of a design on each regression set.
async function regressionEvents(
  design: Design,
): Promise<Map<string, ReadonlyMap<string, string>>> {
  const events = new Map<string, ReadonlyMap<string, string>>();
  for (const set of regression.values()) {
    using stream = await new Stream(
      { ...set, family: 'regression', sets: [set.name] },
      design,
      await models.model(design),
    ).fill();
    events.set(set.name, await stream.run(design));
  }
  return events;
}

const referenceEvents = await regressionEvents(reference);
const evaluations: Evaluation[] = [];
const records: Record<string, Record<string, unknown>> = {};
const eligible = new Map<string, boolean>();
for (const candidate of rule.candidates) {
  const model = await models.model(candidate.recipe);
  using filled = new DisposableStack();
  const streams: FilledStream[] = [];
  for (const fold of folds)
    streams.push(
      filled.use(await new Stream(fold, candidate.recipe, model).fill()),
    );
  const evaluation = await evaluate(candidate, streams);
  evaluations.push(evaluation);
  console.log(
    `${candidate.name}: nested objective ${evaluation.objective.toFixed(4)}, threshold ${evaluation.design.threshold} (${Math.round((performance.now() - started) / 1000)} s)`,
  );
}

// E2 compares with the reference design as it is, or with the nested-CV
// score of a candidate.
const { family } = rule.e2;
const e2Score =
  rule.e2.against === 'reference'
    ? await referenceScore(family)
    : familyF05(byName(rule.e2.against.candidate));
for (const evaluation of evaluations) {
  const events = await regressionEvents(evaluation.design);
  const checks = Object.fromEntries(
    [...regression.values()].map((set) => {
      const eventOf = lookUp(events, set.name);
      const interval = changeOfMainScore(
        set.rows,
        eventOf,
        lookUp(referenceEvents, set.name),
      );
      return [
        set.name,
        {
          conllF05: score(set.rows, set.texts, eventOf, []).conll.f05,
          interval,
          notEntirelyBelow0: interval.high >= 0,
        },
      ];
    }),
  );
  const E1 = Object.values(evaluation.families).every(
    (scores) =>
      scores.conll.f05 >
      Math.max(scores.baselines.allSingletons, scores.baselines.allInOne),
  );
  const E2 = familyF05(evaluation) > e2Score;
  const E3 = Object.values(checks).every((check) => check.notEntirelyBelow0);
  eligible.set(evaluation.candidate.name, E1 && E2 && E3);
  records[evaluation.candidate.name] = {
    ...evaluation.record,
    eligibility: {
      reference: rule.reference.design,
      e2: { family, against: rule.e2.against, score: e2Score },
      regression: checks,
      E1,
      E2,
      E3,
      eligible: E1 && E2 && E3,
    },
  };
}

const choice = choose();
writeFileSync(
  join(folder, 'plan.json'),
  `${JSON.stringify(
    {
      round,
      hashes: {
        'selection-rule.json': sha256(ruleBytes),
        labels: Object.fromEntries(
          [...training.keys(), ...regression.keys()].map((name) => [
            name,
            readMetadata(name).labelsSha256,
          ]),
        ),
      },
      candidates: records,
      choice,
    },
    null,
    2,
  )}\n`,
);
console.log(
  `Round ${round}: chosen ${choice.chosen ?? 'none'} (${Math.round((performance.now() - started) / 1000)} s). Wrote eval/rounds/${round}/plan.json.`,
);

// The choice of the rule: the one eligible candidate, or the best eligible
// challenger whose gain over the incumbent is above 0.
function choose(): {
  chosen: string | null;
  comparison?: Record<string, unknown>;
} {
  if (rule.choice === undefined) {
    const [only] = rule.candidates;
    return {
      chosen: only !== undefined && eligible.get(only.name) ? only.name : null,
    };
  }
  const incumbent = byName(rule.choice.incumbent);
  const challenger = rule.choice.challengers
    .map(byName)
    .filter((evaluation) => eligible.get(evaluation.candidate.name))
    .toSorted((a, b) => b.objective - a.objective)[0];
  if (challenger === undefined) return { chosen: null };
  const interval = crossValidatedChange({
    folds: folds.map((fold) => ({
      name: fold.name,
      family: fold.family,
      gold: new Map(fold.rows.map((row) => [row.id, row.event])),
    })),
    challenger: challenger.outer,
    incumbent: incumbent.outer,
  });
  return {
    chosen: interval.low > 0 ? challenger.candidate.name : null,
    comparison: {
      challenger: challenger.candidate.name,
      incumbent: incumbent.candidate.name,
      interval,
    },
  };
}

// The nested-CV main score of a candidate on the family of E2.
function familyF05(evaluation: Evaluation): number {
  const scores = evaluation.families[family];
  if (scores === undefined)
    throw new Error(`The rule has no fold of the family ${family}.`);
  return scores.conll.f05;
}

function byName(name: string): Evaluation {
  const evaluation = evaluations.find(
    (candidate) => candidate.candidate.name === name,
  );
  if (evaluation === undefined)
    throw new Error(`The rule has no candidate ${name}.`);
  return evaluation;
}

// The mean main score of the reference design as it is on the folds of a
// family.
async function referenceScore(name: string): Promise<number> {
  const scores: number[] = [];
  for (const fold of folds.filter((fold) => fold.family === name)) {
    using stream = await new Stream(
      fold,
      reference,
      await models.model(reference),
    ).fill();
    const { gold, predicted } = partitions(
      fold.rows,
      await stream.run(reference),
    );
    scores.push(mainScore(gold, predicted));
  }
  return scores.reduce((sum, value) => sum + value, 0) / scores.length;
}

// The sets of one role, with their texts. The role in set.json is read
// before the answer key, so the fit never opens a set of another role. An
// exam set that was scored once is a regression set (roles.ts decide), and
// an exam set that was never scored is refused. Each
// lead of each design goes into the vector cache of the design for the set,
// as the runner puts it there.
async function load(names: readonly string[], role: Role): Promise<LoadedSets> {
  const sets = new LoadedSets();
  for (const name of names) {
    const metadata = readMetadata(name);
    const decision = decide(metadata, false);
    if (!decision.run || decision.role !== role)
      throw new Error(
        `${name} has the role ${decision.run ? decision.role : metadata.role}, and the rule names it a ${role} set. The fit refuses it.`,
      );
    const set = readSet(name);
    const { texts, vanished, changed } = await sources[metadata.text].texts(
      set,
      false,
    );
    if (vanished.length > 0 || changed.length > 0)
      console.log(
        `${name}: ${vanished.length} vanished and ${changed.length} changed texts.`,
      );
    for (const design of [
      ...rule.candidates.map((candidate) => candidate.recipe),
      reference,
    ]) {
      using caches = new DisposableStack();
      const vectors = await models.vectors(design, name, caches);
      await vectors.upsert(
        [
          ...analysedAsFed(
            new Corpus(set.rows, texts).reports,
            design,
          ).values(),
        ].flatMap(({ id, text, day }) =>
          text === null
            ? []
            : [{ id, text, publishedAt: new Date(day * DAY_MS) }],
        ),
      );
    }
    sets.set(name, { name, rows: set.rows, texts });
  }
  return sets;
}
