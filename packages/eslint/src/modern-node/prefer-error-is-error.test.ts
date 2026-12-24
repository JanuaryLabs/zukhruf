import { describe, test } from 'node:test';

import unicorn from 'eslint-plugin-unicorn';

import { ruleOf } from '../authoring/rule-module.ts';
import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './prefer-error-is-error.ts';

const messageId = 'prefer-error-is-error';

/** `code` is reported, `--fix` does not change it, and the editor offers `rewrite`. */
function suggests(code: string, rewrite: string) {
  return {
    code,
    output: null,
    errors: [{ messageId, suggestions: [{ messageId, output: rewrite }] }],
  };
}

describe('prefer-error-is-error', () => {
  test('a comparison of the toString tag, which the uncaught error of a worker thread passes too, is reported, and the rewrite is only a suggestion', () => {
    typescriptRuleTester().run('prefer-error-is-error', rule, {
      valid: [`Error.isError(x);`, `x instanceof TypeError;`],
      invalid: [
        suggests(
          `Object.prototype.toString.call(x) === '[object Error]';`,
          `Error.isError(x);`,
        ),
        suggests(
          `Object.prototype.toString.call(x) !== '[object Error]';`,
          `!Error.isError(x);`,
        ),
      ],
    });
  });

  test('instanceof Error passes as an alternative to Error.isError of the same value, in either order and in a longer || chain', () => {
    typescriptRuleTester().run('prefer-error-is-error', rule, {
      valid: [
        `Error.isError(x) || x instanceof Error;`,
        `x instanceof Error || Error.isError(x);`,
        `(Error.isError(x) || x instanceof Error) && ready;`,
        `!(Error.isError(x) || x instanceof Error);`,
        `ready || Error.isError(x) || x instanceof Error;`,
        `Error.isError(x) || x instanceof Error || ready;`,
        `x instanceof Error || ready || Error.isError(x);`,
      ],
      invalid: [],
    });
  });

  test('instanceof Error passes in each other place where Error.isError of the same value is known to be false', () => {
    typescriptRuleTester().run('prefer-error-is-error', rule, {
      valid: [
        `!Error.isError(x) && !(x instanceof Error);`,
        `!(x instanceof Error) && !Error.isError(x);`,
        `!Error.isError(x) && x instanceof Error;`,
        `!Error.isError(x) && (ready || x instanceof Error);`,
        `Error.isError(x) || (x instanceof Error && typeof x.stack === 'string');`,
        `Error.isError(x) || (ready && x instanceof Error);`,
        `Error.isError(x) || !(ready || !(x instanceof Error));`,
        `Error.isError(x) || (Error.isError(x) && x instanceof Error);`,
      ],
      invalid: [],
    });
  });

  test('the value can be a name, this, or a member with a fixed key, also through ?., !, as and satisfies', () => {
    typescriptRuleTester().run('prefer-error-is-error', rule, {
      valid: [
        `Error.isError(event.error) || event.error instanceof Error;`,
        `class A { #cause; is() { return Error.isError(this.#cause) || this.#cause instanceof Error; } }`,
        `Error.isError(this) || this instanceof Error;`,
        `Error.isError(errors[0]) || errors[0] instanceof Error;`,
        `Error.isError(e['error']) || e['error'] instanceof Error;`,
        `Error.isError(e?.error) || e?.error instanceof Error;`,
        `Error.isError(x!) || x! instanceof Error;`,
        `Error.isError(x as A) || (x as A) instanceof Error;`,
        `Error.isError(x) || (x as A) instanceof Error;`,
        `Error.isError((x as A).cause) || x!.cause instanceof Error;`,
        `Error.isError(x satisfies A) || x instanceof Error;`,
      ],
      invalid: [],
    });
  });

  test('instanceof Error where Error.isError of the same value is not known is reported, and the rewrite is only a suggestion: it loses the uncaught error of a worker thread', () => {
    typescriptRuleTester().run('prefer-error-is-error', rule, {
      valid: [],
      invalid: [
        suggests(`x instanceof Error;`, `Error.isError(x);`),
        suggests(`!(x instanceof Error);`, `!(Error.isError(x));`),
        suggests(
          `a || x instanceof Error || b;`,
          `a || Error.isError(x) || b;`,
        ),
        suggests(
          `a instanceof Error || Error.isError(b);`,
          `Error.isError(a) || Error.isError(b);`,
        ),
        suggests(
          `Error.isError(a.cause) || b.cause instanceof Error;`,
          `Error.isError(a.cause) || Error.isError(b.cause);`,
        ),
        suggests(
          `Error.isError(a.cause) || a.reason instanceof Error;`,
          `Error.isError(a.cause) || Error.isError(a.reason);`,
        ),
        suggests(
          `Error.isError(errors[0]) || errors[1] instanceof Error;`,
          `Error.isError(errors[0]) || Error.isError(errors[1]);`,
        ),
        suggests(
          `Error.isError(a as A) || (b as A) instanceof Error;`,
          `Error.isError(a as A) || Error.isError(b as A);`,
        ),
        suggests(
          `class A { #cause; is() { return Error.isError(this['#cause']) || this.#cause instanceof Error; } }`,
          `class A { #cause; is() { return Error.isError(this['#cause']) || Error.isError(this.#cause); } }`,
        ),
        suggests(
          `class A { #cause; #reason; is() { return Error.isError(this.#cause) || this.#reason instanceof Error; } }`,
          `class A { #cause; #reason; is() { return Error.isError(this.#cause) || Error.isError(this.#reason); } }`,
        ),
        suggests(
          `!Error.isError(a) && !(b instanceof Error);`,
          `!Error.isError(a) && !(Error.isError(b));`,
        ),
        suggests(
          `(Error.isError(x) || a) && (x instanceof Error || b);`,
          `(Error.isError(x) || a) && (Error.isError(x) || b);`,
        ),
        suggests(
          `(Error.isError(x) && ready) || x instanceof Error;`,
          `(Error.isError(x) && ready) || Error.isError(x);`,
        ),
        suggests(
          `Error.isError(x) ?? x instanceof Error;`,
          `Error.isError(x) ?? Error.isError(x);`,
        ),
        suggests(
          `Other.isError(x) || x instanceof Error;`,
          `Other.isError(x) || Error.isError(x);`,
        ),
        suggests(
          `Error.captureStackTrace(x) || x instanceof Error;`,
          `Error.captureStackTrace(x) || Error.isError(x);`,
        ),
        // Two reads can give two values.
        suggests(
          `Error.isError(next()) || next() instanceof Error;`,
          `Error.isError(next()) || Error.isError(next());`,
        ),
        suggests(
          `Error.isError(next().error) || next().error instanceof Error;`,
          `Error.isError(next().error) || Error.isError(next().error);`,
        ),
        suggests(
          `Error.isError(x[k]) || x[k] instanceof Error;`,
          `Error.isError(x[k]) || Error.isError(x[k]);`,
        ),
        suggests(
          `Error.isError(next()) && next() instanceof Error;`,
          `Error.isError(next()) && Error.isError(next());`,
        ),
      ],
    });
  });

  test('instanceof Error where Error.isError of the same value is known to be true is reported, and the rewrite is only a suggestion: it lets the error of a vm context through', () => {
    typescriptRuleTester().run('prefer-error-is-error', rule, {
      valid: [],
      invalid: [
        suggests(
          `Error.isError(x) && x instanceof Error;`,
          `Error.isError(x) && Error.isError(x);`,
        ),
        suggests(
          `!Error.isError(x) || !(x instanceof Error);`,
          `!Error.isError(x) || !(Error.isError(x));`,
        ),
      ],
    });
  });

  test('a comparison with a comment in it is reported with no suggestion, which would remove the comment', () => {
    typescriptRuleTester().run('prefer-error-is-error', rule, {
      valid: [],
      invalid: [
        {
          code: `x /* why */ instanceof Error;`,
          output: null,
          errors: [{ messageId }],
        },
      ],
    });
  });

  test('the rule of unicorn reports the pair and its fix drops the second half: when it stops, turn it on in modern-node/recommended and delete this rule', () => {
    typescriptRuleTester().run(
      'unicorn/prefer-error-is-error',
      ruleOf(unicorn, 'prefer-error-is-error'),
      {
        valid: [],
        invalid: [
          {
            code: `Error.isError(x) || x instanceof Error;`,
            output: `Error.isError(x) || Error.isError(x);`,
            errors: [{ messageId }],
          },
        ],
      },
    );
  });
});
