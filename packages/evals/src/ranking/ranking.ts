// One ranked list compared with the qrels of its query: the grade of the
// document at each rank, the relevant and the judged nonrelevant documents of
// the qrels, and the ideal grades, the positive grades of the qrels from the
// highest. As trec_eval reads the qrels (form_res_rels.c), a document that
// the qrels do not hold is not in the pool (its grade is undefined), and a
// negative grade is in the pool but unjudged; a grade of 0 is judged
// nonrelevant, and a grade of 1 or more is relevant (the relevance level 1).
// Most measures read every document below the level as nonrelevant. A list
// holds each id once, as trec_eval refuses a document twice in one query.
export class Ranking {
  readonly grades: readonly (number | undefined)[];
  readonly relevant: number;
  readonly nonrelevant: number;
  readonly ideal: readonly number[];
  readonly #ids: readonly string[];
  readonly #qrels: ReadonlyMap<string, number>;

  constructor(ids: readonly string[], qrels: ReadonlyMap<string, number>) {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const id of ids) (seen.has(id) ? twice : seen).add(id);
    if (twice.size > 0)
      throw new RangeError(
        `A ranked list holds each document once. Twice: ${[...twice].join(', ')}`,
      );
    this.#ids = ids;
    this.#qrels = qrels;
    this.grades = ids.map((id) => qrels.get(id));
    const judged = [...qrels.values()];
    this.relevant = judged.filter(isRelevant).length;
    this.nonrelevant = judged.filter(
      (grade) => isJudged(grade) && !isRelevant(grade),
    ).length;
    this.ideal = judged
      .filter((grade) => grade > 0)
      .toSorted((left, right) => right - left);
  }

  // The condensed list (Sakai 2007): the judged documents in their order,
  // against the same qrels, as trec_eval's -J gives every measure.
  judgedOnly(): Ranking {
    return new Ranking(
      this.#ids.filter((id) => isJudged(this.#qrels.get(id))),
      this.#qrels,
    );
  }
}

export function isRelevant(grade: number | undefined): boolean {
  return grade !== undefined && grade >= 1;
}

export function isJudged(grade: number | undefined): boolean {
  return grade !== undefined && grade >= 0;
}

// A cutoff of a measure: the first k ranks.
export function cutoff(k: number): number {
  if (!Number.isInteger(k) || k < 1)
    throw new RangeError(`k is a whole number of 1 or more, not ${k}`);
  return k;
}

// The ranking that a measure scores: its condensed list when the measure is
// judged-only (ir_measures' judged_only, trec_eval's -J), else the list.
export function scoredRanking(ranking: Ranking, judgedOnly: boolean): Ranking {
  return judgedOnly ? ranking.judgedOnly() : ranking;
}
