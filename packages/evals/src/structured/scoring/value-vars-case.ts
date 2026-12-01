import type { CaseReader } from '../../scoring/scorecard-scorer.ts';
import { JsonValue } from '../comparison/json-value.ts';
import type { JsonSchema } from '../schema/json-schema.ts';
import { Case } from './case.ts';

// Reads a case from the vars of a test (Strategy): vars.expected as a
// JavaScript value, as a TypeScript promptfoo config writes it, so an integral
// float such as 7.0 is already 7; TextVarsCase reads JSON text without that
// loss. One JsonSchema, when the reader has one, serves every case. A test
// without a weight weighs 1.
export class ValueVarsCase implements CaseReader<Case> {
  readonly #schema: JsonSchema | undefined;

  constructor({ schema }: { readonly schema?: JsonSchema } = {}) {
    this.#schema = schema;
  }

  from(vars: Readonly<Record<string, unknown>>): Case {
    const { weight } = vars;
    if (!Object.hasOwn(vars, 'expected'))
      throw new Error(
        'A value vars case needs vars.expected: the expected value of the test',
      );
    if (weight !== undefined && typeof weight !== 'number')
      throw new Error(`vars.weight is a number, not ${JSON.stringify(weight)}`);
    return new Case({
      expected: JsonValue.from(vars['expected']).value,
      ...(this.#schema === undefined ? {} : { schema: this.#schema }),
      weight: weight ?? 1,
    });
  }
}
