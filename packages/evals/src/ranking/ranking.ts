import { emptyId } from './empty-id.ts';

// One ranked list compared with the qrels of its query: the id and the grade
// of the document at each rank (ids[i] has grades[i]), the qrels, the relevant
// and the judged nonrelevant documents of the qrels at a relevance level, and
// the ideal grades, the positive grades of the qrels from the highest. As
// trec_eval reads the qrels (form_res_rels.c), a document that the qrels do
// not hold is not in the pool (its grade is undefined), and a negative grade
// is in the pool but unjudged; a grade of 0 is judged nonrelevant, and a grade
// at or above the level of a measure is relevant (trec_eval's -l, 1 unless the
// measure says another). Most measures read every document below the level as
// nonrelevant; nDCG reads the grade. A measure of a host reads the ids for a
// fact of a document beside its grade, such as the source of a passage, as
// ir_measures' custom measures read doc_id. A list holds each id once, as
// trec_eval refuses a document twice in one query, and no empty id (ranking ADR
// 0029).
export class Ranking {
  readonly ids: readonly string[];
  readonly grades: readonly (number | undefined)[];
  readonly ideal: readonly number[];
  readonly qrels: ReadonlyMap<string, number>;

  constructor(ids: readonly string[], qrels: ReadonlyMap<string, number>) {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const id of ids) (seen.has(id) ? twice : seen).add(id);
    if (seen.has(''))
      throw new RangeError(emptyId('A document id of a ranked list'));
    if (twice.size > 0)
      throw new RangeError(
        `A ranked list holds each document once. Twice: ${[...twice].join(', ')}`,
      );
    this.ids = ids;
    this.qrels = qrels;
    this.grades = ids.map((id) => qrels.get(id));
    this.ideal = [...qrels.values()]
      .filter((grade) => grade > 0)
      .toSorted((left, right) => right - left);
  }

  // The documents of the qrels with a grade of level or more: trec_eval's
  // num_rel at -l level.
  relevant(level: number): number {
    return [...this.qrels.values()].filter((grade) => isRelevant(grade, level))
      .length;
  }

  // The documents of the qrels with a grade from 0 to level - 1: bpref's N.
  nonrelevant(level: number): number {
    return [...this.qrels.values()].filter(
      (grade) => isJudged(grade) && !isRelevant(grade, level),
    ).length;
  }

  // The condensed list (Sakai 2007): the judged documents in their order,
  // against the same qrels, as trec_eval's -J gives every measure.
  judgedOnly(): Ranking {
    return new Ranking(
      this.ids.filter((id) => isJudged(this.qrels.get(id))),
      this.qrels,
    );
  }
}

export function isRelevant(grade: number | undefined, level: number): boolean {
  return grade !== undefined && grade >= level;
}

/**
 * Whether a grade is a judgment: 0 or more. A grade below 0 is in the pool but
 * unjudged, and undefined is a document that the qrels do not hold, as
 * trec_eval reads them.
 */
export function isJudged(grade: number | undefined): boolean {
  return grade !== undefined && grade >= 0;
}

// A cutoff of a measure: the first k ranks.
export function cutoff(k: number): number {
  if (!Number.isInteger(k) || k < 1)
    throw new RangeError(`k is a whole number of 1 or more, not ${k}`);
  return k;
}

// The relevance level of a measure: the lowest grade that it reads as
// relevant, trec_eval's -l. A whole number of 1 or more, as pytrec_eval
// refuses a level below 1: at 0, a judged nonrelevant document would be
// relevant. No upper bound: the package does not know a collection's scale,
// and a level above every grade gives each measure the whole 0.
export function relevanceLevel(level: number): number {
  if (!Number.isInteger(level) || level < 1)
    throw new RangeError(
      `A relevance level is a whole number of 1 or more, not ${level}`,
    );
  return level;
}

// The ranking that a measure scores: its condensed list when the measure is
// judged-only (ir_measures' judged_only, trec_eval's -J), else the list.
export function scoredRanking(ranking: Ranking, judgedOnly: boolean): Ranking {
  return judgedOnly ? ranking.judgedOnly() : ranking;
}
