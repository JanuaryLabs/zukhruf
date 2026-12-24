import { fileURLToPath } from 'node:url';

import type { Weighted } from '../scoring/scorecard-scorer.ts';
import type { BreakdownAssertion } from './breakdown-assertion.ts';
import type { GradingResult } from './grading-result.ts';
import { ScorerAssertion } from './scorer-assertion.ts';

// The vars of the test that promptfoo gives a javascript assertion of a
// shared defaultTest.
export type VarsContext = {
  readonly vars: Readonly<Record<string, unknown>>;
};

// An assertion of an assertion module: a scorer, which scores the row, or a
// breakdown, which only adds the named score of each group (structured ADR
// 0018).
export type ModuleAssertion =
  ScorerAssertion<Weighted, unknown> | BreakdownAssertion<Weighted, unknown>;

// A promptfoo javascript assertion that holds only JSON: its value is a file
// reference to one function of an assertion module (promptfoo 0.126.0,
// AssertionSchema). It has no metric: promptfoo replaces the named score of
// an assertion's metric with the score of the assertion times its weight
// (assertionsResult.ts:276-283), which would drop the whole of the ratio. A
// breakdown has the weight 0 and no threshold.
export type FileAssertion =
  | {
      readonly type: 'javascript';
      readonly weight: number;
      readonly threshold: number;
      readonly value: string;
    }
  | {
      readonly type: 'javascript';
      readonly weight: 0;
      readonly value: string;
    };

// The module that promptfoo loads the function of each assertion from
// (structured ADR 0013). promptfoo stores the config of an eval as JSON, and
// --resume and --retry-errors build the run from that stored config, so a
// function in the config is lost and its assertion scores 0. A config holds
// the file references that assert gives, and promptfoo loads each function
// from the default export of the module: importModule reads
// file://<module>:<name> on the default export when the module has one
// (promptfoo 0.126.0, esm.ts:252-260). So the module gives functions as its
// default export, and url is the module's own import.meta.url.
//
// The reference holds the absolute path of the module. promptfoo 0.126.0
// splits a file reference at its first colon (assertions/index.ts:497-508),
// so on Windows the drive of the path ends the path: a defect of promptfoo.
export class AssertionModule<Name extends string> {
  // promptfoo reads a function by the name in its reference, so the names are
  // keys.
  readonly functions: Readonly<
    Record<Name, (output: unknown, context: VarsContext) => GradingResult>
  >;
  readonly #path: string;
  readonly #assertions: Readonly<Record<Name, ModuleAssertion>>;

  constructor(
    url: string,
    assertions: Readonly<Record<Name, ModuleAssertion>>,
  ) {
    this.#path = fileURLToPath(url);
    this.#assertions = assertions;
    this.functions = gradeByName(assertions);
  }

  // One assertion for each name.
  assert(...names: Name[]): FileAssertion[] {
    return names.map((name) => {
      const assertion = this.#assertions[name];
      const value = `file://${this.#path}:${name}`;
      return assertion instanceof ScorerAssertion
        ? {
            type: 'javascript',
            weight: assertion.weight,
            threshold: assertion.threshold,
            value,
          }
        : { type: 'javascript', weight: 0, value };
    });
  }
}

// The grade of each name. A scorer reports under its metric, else its name; a
// breakdown labels its groups with its name. Object.fromEntries types its keys
// as string, so the overload holds the names.
function gradeByName<Name extends string>(
  assertions: Readonly<Record<Name, ModuleAssertion>>,
): AssertionModule<Name>['functions'];
function gradeByName(
  assertions: Readonly<Record<string, ModuleAssertion>>,
): AssertionModule<string>['functions'] {
  return Object.fromEntries(
    Object.entries(assertions).map(([name, assertion]) => [
      name,
      assertion instanceof ScorerAssertion
        ? assertion.grade(assertion.metric ?? name)
        : assertion.grade(name),
    ]),
  );
}
