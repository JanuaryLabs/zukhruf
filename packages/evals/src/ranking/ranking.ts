// One ranked list compared with the qrels of its query: the grade of the
// document at each rank (0 for a document that the qrels do not judge), the
// relevant documents of the qrels, and the ideal grades, the positive grades
// of the qrels from the highest. A document is relevant at the relevance
// level 1: a grade of 1 or more. A list holds each id once, as trec_eval
// refuses a document twice in one query.
export class Ranking {
  readonly grades: readonly number[];
  readonly relevant: number;
  readonly ideal: readonly number[];

  constructor(ids: readonly string[], qrels: ReadonlyMap<string, number>) {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const id of ids) (seen.has(id) ? twice : seen).add(id);
    if (twice.size > 0)
      throw new RangeError(
        `A ranked list holds each document once. Twice: ${[...twice].join(', ')}`,
      );
    this.grades = ids.map((id) => qrels.get(id) ?? 0);
    this.relevant = [...qrels.values()].filter(isRelevant).length;
    this.ideal = [...qrels.values()]
      .filter((grade) => grade > 0)
      .toSorted((left, right) => right - left);
  }
}

export function isRelevant(grade: number): boolean {
  return grade >= 1;
}

// A cutoff of a measure: the first k ranks.
export function cutoff(k: number): number {
  if (!Number.isInteger(k) || k < 1)
    throw new RangeError(`k is a whole number of 1 or more, not ${k}`);
  return k;
}
