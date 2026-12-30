import { RefusedDataError } from '../refused-data-error.ts';
import type { RunScores } from './run-scores.ts';
import { DECIMAL, trecId, trecLines } from './trec-lines.ts';

// trec_eval prints the run's name as the measure runid of the query all
// (m_runid.c), and the mean of each measure as its query all.
const RUN_ID = 'runid';
const ALL = 'all';

/**
 * The text of trec_eval's `-q` output, `measure query value` lines, which
 * trectools' `TrecRes` reads: `runid all <run>`, then for each measure a line
 * for each query and its `all` line.
 */
export class TrecRes {
  /**
   * Reads the run's name and the value of each measure for each query. An
   * `all` line must hold a number, and is not read: it is the mean of the
   * lines above it. Text that it refuses is a `RefusedDataError`.
   */
  parse(text: string): RunScores {
    let run: string | undefined;
    const scores = new Map<string, Map<string, number>>();
    for (const { number, text: line, fields } of trecLines(text)) {
      const [measure, query, value] = fields;
      if (
        fields.length !== 3 ||
        measure === undefined ||
        query === undefined ||
        value === undefined
      )
        throw new RefusedDataError(
          `a line of trec_eval -q scores has 3 fields, measure query value, not ${fields.length}: ${JSON.stringify(line)}`,
          { where: `line ${number}` },
        );
      if (measure === RUN_ID && query === ALL) {
        run = value;
        continue;
      }
      const parsed = Number(value);
      if (!DECIMAL.test(value) || !Number.isFinite(parsed))
        throw new RefusedDataError(
          `the value of ${measure} for "${query}" is a finite decimal number, not ${JSON.stringify(value)}`,
          { where: `line ${number}` },
        );
      if (query === ALL) continue;
      const queries = scores.getOrInsertComputed(
        measure,
        () => new Map<string, number>(),
      );
      if (queries.has(query))
        throw new RefusedDataError(
          `the value of ${measure} for "${query}" is given a second time`,
          { where: `line ${number}` },
        );
      queries.set(query, parsed);
    }
    if (run === undefined)
      throw new RefusedDataError(
        `the scores hold no line "${RUN_ID} ${ALL} <run>"`,
      );
    return { run, scores };
  }

  /**
   * `runid all <run>`, then for each measure its `measure query value` lines
   * and its `measure all mean` line, tab-separated, each ending with a
   * newline. A value is the full double, where trec_eval prints 4 decimals,
   * so two runs compare on exact values. The mean is trec_eval's: the plain
   * sum of the values in their order, divided by their count (meas_acc.c,
   * meas_avg.c).
   */
  stringify({ run, scores }: RunScores): string {
    const lines = [`${RUN_ID}\t${ALL}\t${trecId(run)}`];
    for (const [measure, queries] of scores) {
      if (measure === RUN_ID)
        throw new RangeError(
          `trec_eval -q scores name the run with the measure ${RUN_ID}, so no measure takes that name`,
        );
      if (queries.size === 0)
        throw new RangeError(
          `The measure ${measure} of the trec_eval -q scores has a value for one query or more, not none`,
        );
      let sum = 0;
      for (const [query, value] of queries) {
        if (query === ALL)
          throw new RangeError(
            `trec_eval -q scores give the mean of a measure as the query ${ALL}, so no query takes that name`,
          );
        if (!Number.isFinite(value))
          throw new RangeError(
            `The value of ${measure} for "${query}" is a finite number, not ${value}`,
          );
        lines.push(`${trecId(measure)}\t${trecId(query)}\t${value}`);
        sum += value;
      }
      lines.push(`${measure}\t${ALL}\t${sum / queries.size}`);
    }
    return `${lines.join('\n')}\n`;
  }
}
