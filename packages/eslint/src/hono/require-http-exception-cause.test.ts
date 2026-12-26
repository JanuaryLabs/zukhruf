import { describe, test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './require-http-exception-cause.ts';

const matched = [{ messageId: 'matched' }];

describe('require-http-exception-cause', () => {
  test('an exception with a cause, a response or options that the rule cannot read passes', () => {
    typescriptRuleTester().run('require-http-exception-cause', rule, {
      valid: [
        {
          code: `throw new HTTPException(404, { message: 'No such order', cause: { code: 'orders/not-found', detail } });`,
        },
        { code: `throw new HTTPException(404, { message, cause });` },
        { code: `throw new HTTPException(404, { 'cause': { code } });` },
        { code: `throw new HTTPException(401, { res: challenge });` },
        { code: `throw new HTTPException(404, { ...options });` },
        { code: `throw new HTTPException(404, options);` },
        { code: `throw new HTTPException(404, describe(error));` },
        { code: `throw new HTTPException(...failure);` },
        { code: `throw new HTTPException(404, ...rest);` },
        { code: `throw new DomainError(404);` },
      ],
      invalid: [],
    });
  });

  test('an exception with only a status, or with options that have no cause, is reported', () => {
    typescriptRuleTester().run('require-http-exception-cause', rule, {
      valid: [],
      invalid: [
        { code: `throw new HTTPException(404);`, errors: matched },
        { code: `throw new HTTPException(404, {});`, errors: matched },
        {
          code: `throw new HTTPException(404, { message: 'No such order' });`,
          errors: matched,
        },
        {
          // The cause of the error inside the message is not the exception's.
          code: `throw new HTTPException(404, { message: text(new Error('x', { cause })) });`,
          errors: matched,
        },
        {
          code: `throw new HTTPException(404, { [cause]: 'orders/not-found' });`,
          errors: matched,
        },
        {
          code: `const missing = () => new HTTPException(status, { message });`,
          errors: matched,
        },
      ],
    });
  });
});
