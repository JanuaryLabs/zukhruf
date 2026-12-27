import { describe, test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './require-payload-select.ts';

type Report = 'wholeSource' | 'unknownSource' | 'notPayloadRead';

const HEADER = `import { validate } from '@sdk-it/hono/runtime';\n`;

function passes(...codes: string[]): void {
  typescriptRuleTester().run('require-payload-select', rule, {
    valid: codes,
    invalid: [],
  });
}

function reports(messageId: Report, ...codes: string[]): void {
  typescriptRuleTester().run('require-payload-select', rule, {
    valid: [],
    invalid: codes.map((code) => ({
      code,
      output: null,
      errors: [{ messageId }],
    })),
  });
}

/** A route file whose selector has one field with this `select`. */
function selecting(select: string, parameter = 'payload'): string {
  return `${HEADER}validate((${parameter}) => ({ a: { select: ${select}, against: z.string() } }));`;
}

describe('require-payload-select', () => {
  test('one value of each source, and the whole body, pass', () => {
    passes(
      selecting('payload.query.x'),
      selecting('payload.params.id'),
      selecting('payload.queries.tags'),
      selecting(`payload.headers['x-token']`),
      selecting('payload.headers[NAME]'),
      selecting('payload.body'),
      selecting('payload.body.name'),
      selecting('input.query.x', 'input'),
      selecting('payload.query.x', 'payload = fallback'),
    );
  });

  test('a read inside a type assertion, a non-null assertion, satisfies or an optional chain passes', () => {
    passes(
      selecting('payload.query.x!'),
      selecting('(payload.query.x as never)'),
      selecting('(payload.query.x satisfies unknown)'),
      selecting('payload.query?.x'),
      selecting('(payload.query as Query).x'),
      selecting('payload!.query!.x'),
    );
  });

  test('a source destructured from the parameter passes, also renamed or with a default', () => {
    passes(
      `${HEADER}validate(({ body, query }) => ({
        a: { select: body.name, against: z.string() },
        b: { select: query.page, against: z.string() },
        c: { select: body, against: z.object({}) },
      }));`,
      selecting('b', '{ body: b }'),
      selecting('q.page', '{ query: q }'),
      selecting('h.token', `{ 'headers': h }`),
      selecting('body', '{ body = {} }'),
      selecting('query.page', '{ query } = {}'),
    );
  });

  test('a correct selector passes in the two-argument form and in a block body', () => {
    passes(
      `${HEADER}validate('application/json', (p) => ({ a: { select: p.body.x, against: z.string() } }));`,
      `${HEADER}validate((p) => { const n = 1; return { a: { select: p.query.x, against: z.string() } }; });`,
    );
  });

  test('a call of another function, or of a validate from another module, is not checked', () => {
    passes(
      `import { validate } from './validate.ts'; validate((payload) => ({ a: { select: undefined } }));`,
      `validate((payload) => ({ a: { select: undefined } }));`,
      `${HEADER}function route(validate) { validate((payload) => ({ a: { select: undefined } })); }`,
      `import { other } from '@sdk-it/hono/runtime'; other((payload) => ({ a: { select: undefined } }));`,
      `import * as sdk from '@sdk-it/hono/runtime'; sdk.other((payload) => ({ a: { select: undefined } }));`,
      // The root of @sdk-it/hono exports no validate.
      `import { validate } from '@sdk-it/hono'; validate((payload) => ({ a: { select: undefined } }));`,
    );
  });

  test('an object that is not a field of the selector is not checked', () => {
    passes(
      `${HEADER}validate((payload) => { const pick = () => { return { a: { select: undefined } }; }; return { a: { select: payload.query.x } }; });`,
      `${HEADER}validate((payload) => ({ a: field, ...rest, b: { against: z.string() }, c: { [select]: undefined } }));`,
      `${HEADER}validate('application/json', selector);`,
    );
  });

  test('a select that is no read of the parameter is reported', () => {
    reports(
      'notPayloadRead',
      selecting('flag ? payload.query.a : undefined'),
      selecting('payload.query.a ?? payload.query.b'),
      selecting('undefined'),
      selecting(`'x'`),
      selecting(`payload.query('x')`),
      selecting('page'),
      selecting('payload'),
      selecting(`payload['query'].x`),
      selecting('payload.body.user.name'),
      selecting('other.query.x'),
      `${HEADER}const payload = other; validate((p) => ({ a: { select: payload.query.x, against: z.string() } }));`,
      `${HEADER}validate((payload) => { const page = payload.query.page; return { a: { select: page, against: z.string() } }; });`,
      `${HEADER}validate((payload) => ({ a: { 'select': undefined, against: z.string() } }));`,
      `${HEADER}validate((payload) => ({ a: { select: undefined, against: z.string() } as Field }));`,
    );
  });

  test('a nested destructure, a rest and a computed key are reported', () => {
    reports(
      'notPayloadRead',
      selecting('page', '{ query: { page } }'),
      selecting('rest.page', '{ body, ...rest }'),
      selecting('rest.query.page', '{ body, ...rest }'),
      selecting('q.page', '{ [key]: q }'),
    );
  });

  test('a variable that shadows the parameter, or a source destructured from it, is reported', () => {
    reports(
      'notPayloadRead',
      `${HEADER}validate((payload) => { { const payload = other; return { a: { select: payload.query.x, against: z.string() } }; } });`,
      `${HEADER}validate(({ query }) => { if (flag) { const query = other; return { a: { select: query.x, against: z.string() } }; } return {}; });`,
    );
  });

  test('a whole source other than the body is reported', () => {
    reports(
      'wholeSource',
      selecting('payload.query'),
      selecting('payload.headers!'),
      selecting('query', '{ query }'),
    );
  });

  test('a source that the payload does not have is reported', () => {
    reports(
      'unknownSource',
      selecting('payload.cookies.x'),
      selecting('payload.cookies'),
      selecting('cookies.x', '{ cookies }'),
    );
  });

  test('validate and openapi are followed through an alias and a namespace', () => {
    for (const [imports, callee] of [
      [`import { validate as v } from '@sdk-it/hono/runtime';`, 'v'],
      [`import { openapi } from '@sdk-it/hono/runtime';`, 'openapi'],
      [`import * as sdk from '@sdk-it/hono/runtime';`, 'sdk.validate'],
      [`import * as sdk from '@sdk-it/hono/runtime';`, 'sdk.openapi'],
    ] as const) {
      passes(
        `${imports} ${callee}((payload) => ({ a: { select: payload.query.x } }));`,
      );
      reports(
        'notPayloadRead',
        `${imports} ${callee}((payload) => ({ a: { select: undefined } }));`,
      );
    }
  });

  test('a bad select is reported in the two-argument form and in each return of a block body', () => {
    typescriptRuleTester().run('require-payload-select', rule, {
      valid: [],
      invalid: [
        {
          code: `${HEADER}validate('application/json', (p) => ({ a: { select: p.query, against: z.string() } }));`,
          output: null,
          errors: [{ messageId: 'wholeSource', data: { source: 'query' } }],
        },
        {
          code: `${HEADER}validate((p) => { if (flag) { return { a: { select: undefined } }; } return { b: { select: p.cookies.x } }; });`,
          output: null,
          errors: [
            { messageId: 'notPayloadRead' },
            { messageId: 'unknownSource', data: { source: 'cookies' } },
          ],
        },
      ],
    });
  });
});
