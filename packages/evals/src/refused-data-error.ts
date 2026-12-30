import { errors } from './errors.ts';
import { valueText } from './value-text.ts';

/**
 * A reader of evals refuses what a file holds, such as qrels, a run, scores, or
 * a verdicts or decision file, or a row. A family: only a leaf is thrown, and
 * the leaf says the next step (ADR 0025). Any other error of a read is a failure
 * to read the file or a mistake in the code.
 */
export abstract class RefusedDataError extends Error {
  abstract override readonly name:
    | 'RefusedValueError'
    | 'NotJsonError'
    | 'RepeatedEntryError'
    | 'FieldCountError'
    | 'QuotedFieldError'
    | 'OtherRunError'
    | 'MissingRunNameError'
    | 'EmptyQrelsError'
    | 'ContradictoryResultError'
    | 'OutdatedFileError';
  static {
    errors.brandFamily(this, 'RefusedDataError');
  }
}

/** A value is not of the form that its place takes: write the expected value there. */
export class RefusedValueError extends RefusedDataError {
  override readonly name = 'RefusedValueError';
  static {
    errors.brandOperational(this, 'RefusedValueError');
  }

  /** `what` names the value, such as `$.test.seed`, and `where` the place that holds it, such as `line 3`, when the reader knows one. */
  constructor({
    where,
    what,
    verb = 'is',
    expected,
    given,
  }: {
    readonly where?: string;
    readonly what: string;
    readonly verb?: 'is' | 'are';
    readonly expected: string;
    readonly given: unknown;
  }) {
    const place = where === undefined ? '' : `${where}: `;
    super(`${place}${what} ${verb} ${expected}, not ${valueText(given)}`);
  }
}

/** A file, or a line of JSON Lines, is not JSON: repair its text. The error of `JSON.parse` is the cause. */
export class NotJsonError extends RefusedDataError {
  override readonly name = 'NotJsonError';
  static {
    errors.brandOperational(this, 'NotJsonError');
  }

  /** `line` is the line that is not JSON; without it, the whole text is not. */
  constructor(
    cause: SyntaxError,
    line?: { readonly where: string; readonly text: string },
  ) {
    super(
      line === undefined
        ? `not JSON: ${cause.message}`
        : `${line.where}: not JSON: ${JSON.stringify(line.text)}`,
      { cause },
    );
  }
}

/** A file gives one entry twice, such as the grade of a document: remove one of the two. */
export class RepeatedEntryError extends RefusedDataError {
  override readonly name = 'RepeatedEntryError';
  static {
    errors.brandOperational(this, 'RepeatedEntryError');
  }

  /** `where` is the place of the second one. */
  constructor(
    where: string,
    entry:
      | {
          readonly kind: 'grade' | 'document';
          readonly document: string;
          readonly query: string;
        }
      | { readonly kind: 'query'; readonly query: string }
      | {
          readonly kind: 'value';
          readonly measure: string;
          readonly query: string;
        },
  ) {
    let repeated: string;
    switch (entry.kind) {
      case 'grade':
        repeated = `the document "${entry.document}" of the query "${entry.query}" is graded`;
        break;
      case 'document':
        repeated = `the document "${entry.document}" of the query "${entry.query}" is listed`;
        break;
      case 'query':
        repeated = `the query "${entry.query}" is listed`;
        break;
      case 'value':
        repeated = `the value of ${entry.measure} for "${entry.query}" is given`;
        break;
    }
    super(`${where}: ${repeated} a second time`);
  }
}

/** The fields that a line of each format has. */
const LINES = {
  'trec-qrels': 'TREC qrels has 4 fields, query iteration document grade',
  'beir-qrels':
    "BEIR's qrels TSV has 3 fields split by tabs, query document grade",
  'trec-run':
    'a TREC run has 6 fields or more, query iteration document rank score name',
  'trec-res': 'trec_eval -q scores has 3 fields, measure query value',
};

/** A line has another number of fields than its format: give the line its fields. */
export class FieldCountError extends RefusedDataError {
  override readonly name = 'FieldCountError';
  static {
    errors.brandOperational(this, 'FieldCountError');
  }

  /** `given` is the number of fields that the line has. */
  constructor({
    where,
    format,
    given,
    line,
  }: {
    readonly where: string;
    readonly format: 'trec-qrels' | 'beir-qrels' | 'trec-run' | 'trec-res';
    readonly given: number;
    readonly line: string;
  }) {
    super(
      `${where}: a line of ${LINES[format]}, not ${given}: ${JSON.stringify(line)}`,
    );
  }
}

/** A field of BEIR's qrels TSV starts with a double quote: write it with no quotes. */
export class QuotedFieldError extends RefusedDataError {
  override readonly name = 'QuotedFieldError';
  static {
    errors.brandOperational(this, 'QuotedFieldError');
  }

  constructor(where: string, line: string) {
    super(
      `${where}: a field starts with a double quote, which BEIR reads as a quoted field: ${JSON.stringify(line)}`,
    );
  }
}

/** A line of a TREC run names another run than the caller of `parse`: give the name that the file has, or the file of that run. */
export class OtherRunError extends RefusedDataError {
  override readonly name = 'OtherRunError';
  static {
    errors.brandOperational(this, 'OtherRunError');
  }

  constructor(where: string, given: string, expected: string) {
    super(
      `${where}: the line names the run ${JSON.stringify(given)}, not ${JSON.stringify(expected)}`,
    );
  }
}

/** The scores of trec_eval name no run: add the line that names it. */
export class MissingRunNameError extends RefusedDataError {
  override readonly name = 'MissingRunNameError';
  static {
    errors.brandOperational(this, 'MissingRunNameError');
  }

  constructor() {
    super('the scores hold no line "runid all <run>"');
  }
}

/** Qrels judge no query, or no document of a query: give the file that holds the judgments. */
export class EmptyQrelsError extends RefusedDataError {
  override readonly name = 'EmptyQrelsError';
  static {
    errors.brandOperational(this, 'EmptyQrelsError');
  }

  /** `query` is the query with no judged document; without it, the qrels hold no query. */
  constructor(query?: { readonly id: string }) {
    super(
      query === undefined
        ? 'the qrels hold one query or more, not none'
        : `the query "${query.id}" of the qrels has one judged document or more, not none`,
    );
  }
}

/**
 * A verdicts or decision file holds a value that the rest of the file, or the
 * method, does not give: take the file as the run gave it, and do not edit it.
 */
export class ContradictoryResultError extends RefusedDataError {
  override readonly name = 'ContradictoryResultError';
  static {
    errors.brandOperational(this, 'ContradictoryResultError');
  }

  /** `at` is the path of the value, or of the coverage whose runs are not the compared ones. */
  constructor(
    facts:
      | {
          readonly at: string;
          readonly expected: string;
          readonly given: unknown;
        }
      | {
          readonly at: string;
          readonly comparison: string;
          readonly compared: readonly string[];
          readonly covered: readonly string[];
        },
  ) {
    let sentence: string;
    if ('expected' in facts) {
      sentence = `${facts.at} is ${facts.expected}, not ${valueText(facts.given)}`;
    } else {
      const { at, comparison, compared, covered } = facts;
      const uncovered = compared.filter((run) => !covered.includes(run));
      const outside = covered.filter((run) => !compared.includes(run));
      sentence =
        uncovered.length > 0
          ? `${at}: ${comparison} compares ${uncovered.join(', ')}, and no coverage is of ${uncovered.length === 1 ? 'it' : 'them'}; coverage of: ${covered.join(', ')}`
          : `${at}: ${comparison} does not compare ${outside.join(', ')}, and coverage is of ${outside.length === 1 ? 'it' : 'them'}; ${comparison} compares: ${compared.join(', ')}`;
    }
    super(sentence);
  }
}

/** What a verdicts file lacks when it was written before the change. */
const VERDICT_CHANGES = {
  means: 'a verdict carried the means of its runs',
  effectSize: 'a verdict carried its effect size',
  smallestP: 'a verdict carried its smallest p',
  simultaneous: 'a verdict carried its simultaneous interval',
  alpha: 'an inconclusive interval carried its local level alpha',
};

/** An older version of evals wrote the file: compare or decide the runs again, which writes a new one. */
export class OutdatedFileError extends RefusedDataError {
  override readonly name = 'OutdatedFileError';
  static {
    errors.brandOperational(this, 'OutdatedFileError');
  }

  /** `at` is the path of the key that is missing, or of the method. */
  constructor(
    at: string,
    outdated:
      | {
          readonly file: 'verdicts';
          readonly lacks:
            'means' | 'effectSize' | 'smallestP' | 'simultaneous' | 'alpha';
        }
      | {
          readonly file: 'verdicts' | 'decision';
          readonly lacks: 'interval';
        }
      | {
          readonly file: 'verdicts' | 'decision';
          readonly method: 'percentile';
        },
  ) {
    const [result, again] =
      outdated.file === 'verdicts'
        ? ['comparison', 'compare']
        : ['decision', 'decide'];
    let older: string;
    if ('method' in outdated)
      older = `"${outdated.method}": the file was written before the marginal interval was BCa`;
    else if (outdated.lacks === 'interval')
      older = `missing: the file was written before a ${result} named its marginal interval`;
    else
      older = `missing: the file was written before ${VERDICT_CHANGES[outdated.lacks]}`;
    super(`${at} is ${older}; ${again} the runs again`);
  }
}
