// Claims that only the type checker sees: they hold when typecheck passes, as
// each Equal must be true. This file is a host with no declare block of its
// own: importing requestLogging() types the variables it sets.
import { test } from 'node:test';

import type { ForkableLogger } from 'evlog';
import { Hono } from 'hono';

import { requestLogging } from './index.ts';

type Equal<A, B> =
  (<T>(value: T) => T extends A ? 1 : 2) extends <T>(
    value: T,
  ) => T extends B ? 1 : 2
    ? true
    : false;
const holds = (claim: true): true => claim;

void test('a host that imports requestLogging() reads c.var.log as a ForkableLogger and c.var.requestId as a string, with no declare block', () => {
  const app = new Hono();
  app.use(requestLogging({ service: 'api' }));
  app.get('/', (c) => {
    const log = c.get('log');
    const id = c.get('requestId');
    holds(true satisfies Equal<typeof log, ForkableLogger>);
    holds(true satisfies Equal<typeof c.var.log, ForkableLogger>);
    holds(true satisfies Equal<typeof id, string>);
    holds(true satisfies Equal<typeof c.var.requestId, string>);
    return c.text('ok');
  });
});
