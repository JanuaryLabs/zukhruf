import { isJsonObject } from '../json/is-json-object.ts';
import { RefusedDataError } from '../refused-data-error.ts';
import { textRows } from './json-lines-rows.ts';
import { checkKeys } from './qrels-builder.ts';
import { Row } from './row.ts';
import type { RunFormat } from './run-format.ts';
import { Run } from './run.ts';
import type { ScoredDocument } from './scored-document.ts';

/**
 * The keys of a JSON Lines run: a line's query and its list of documents,
 * and an entry's document and score.
 */
export type JsonLinesRunKeys = {
  readonly query: string;
  readonly documents: string;
  readonly document: string;
  readonly score: string;
};

/**
 * A run as JSON Lines, a JSON object for each query with its list of scored
 * documents, `{ [query]: "q1", [documents]: [{ [document]: "d7", [score]:
 * 0.93 }] }`, as an eval harness writes one record for each case (ranking
 * ADR 0024). No leader of ranked lists writes a run as JSON Lines, so the
 * host names every key.
 */
export class JsonLinesRun implements RunFormat {
  readonly #keys: JsonLinesRunKeys;

  /** An empty key, an undefined one, and a key that another role of a line, or of an entry, also takes, are each a RangeError. */
  constructor(keys: JsonLinesRunKeys) {
    checkKeys(
      { query: keys.query, documents: keys.documents },
      'lines of a JSON Lines run',
    );
    checkKeys(
      { document: keys.document, score: keys.score },
      'entries of a JSON Lines run',
    );
    this.#keys = keys;
  }

  /**
   * Reads each line as a query and its documents, ranked by their scores as
   * trec_eval ranks them, not by their place in the list; the caller names
   * the run, as `TrecRun.parse` does. An id that is a number is its string,
   * as the JSON Lines qrels read it. A list with no entry is a query that the
   * run answered with no document, which a TREC run cannot hold, so the run
   * leaves it out, and trec_eval's `-c` scores it as a query that the run
   * lacks. The other fields are ignored. Text with no line is the run that
   * answered no query. A line that is not a JSON object, a field of another
   * type, an empty id, a query listed twice, a document listed twice for a
   * query and a score that is not finite are each a RefusedDataError that
   * starts with its line, such as `line 2: `.
   */
  parse(text: string, { name }: { readonly name: string }): Run {
    const { query, documents } = this.#keys;
    const queries = new Map<string, readonly ScoredDocument[]>();
    const seen = new Set<string>();
    for (const row of textRows(text)) {
      const queryId = row.id([query]);
      if (seen.has(queryId))
        throw new RefusedDataError(
          `the query "${queryId}" is listed a second time`,
          { where: row.where },
        );
      seen.add(queryId);
      const list = row.field(documents);
      if (!Array.isArray(list))
        throw row.fieldError(documents, 'a list of scored documents', list);
      const scored = this.#scored(row, queryId, list);
      if (scored.length > 0) queries.set(queryId, scored);
    }
    return new Run(queries, { name });
  }

  /** A line for each query of the run, its documents in trec_eval's order, each line ending with a newline; a run that answered no query is no line. */
  stringify(run: Run): string {
    const { query, documents, document, score } = this.#keys;
    return [...run.queries]
      .map(
        (queryId) =>
          `${JSON.stringify({
            [query]: queryId,
            [documents]: run.ranked(queryId).map(({ id, score: value }) => ({
              [document]: id,
              [score]: value,
            })),
          })}\n`,
      )
      .join('');
  }

  #scored(
    row: Row,
    queryId: string,
    list: readonly unknown[],
  ): ScoredDocument[] {
    const { documents, document, score } = this.#keys;
    const ids = new Set<string>();
    return list.map((value, at) => {
      if (!isJsonObject(value))
        throw row.fieldError(
          `entry ${at + 1} of ${documents}`,
          'a JSON object',
          value,
        );
      const entry = new Row(
        `${row.where}: entry ${at + 1} of ${documents}`,
        value,
      );
      const id = entry.id([document]);
      if (ids.has(id))
        throw new RefusedDataError(
          `the document "${id}" of the query "${queryId}" is listed a second time`,
          { where: row.where },
        );
      ids.add(id);
      const given = entry.field(score);
      if (typeof given !== 'number')
        throw entry.fieldError(score, 'a number', given);
      // JSON.parse reads a number beyond the doubles, such as 1e400, as
      // Infinity, which no run holds.
      if (!Number.isFinite(given))
        throw new RefusedDataError(
          `${score} is a finite number, not ${given}`,
          { where: entry.where },
        );
      return { id, score: given };
    });
  }
}
