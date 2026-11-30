import type { CaseReader } from '../scoring/scorecard-scorer.ts';
import { QrelsCase } from './qrels-case.ts';

// Reads a case from the vars of a test (Strategy): vars.expected is the
// qrels of the query, an object of document ids and their grades, and
// vars.weight is a number. A test without a weight weighs 1.
export class QrelsVarsCase implements CaseReader<QrelsCase> {
  from(vars: Readonly<Record<string, unknown>>): QrelsCase {
    const { expected, weight } = vars;
    if (
      typeof expected !== 'object' ||
      expected === null ||
      Array.isArray(expected)
    )
      throw new TypeError(
        `vars.expected is the qrels of the query, an object of document ids and their grades, not ${JSON.stringify(expected)}`,
      );
    if (weight !== undefined && typeof weight !== 'number')
      throw new TypeError(
        `vars.weight is a number, not ${JSON.stringify(weight)}`,
      );
    return new QrelsCase({
      expected: new Map(Object.entries(expected)),
      weight: weight ?? 1,
    });
  }
}
