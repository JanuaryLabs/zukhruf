import assert from 'node:assert/strict';

import * as pgBossPlans from 'pg-boss/dist/plans.js';

import { test } from '@zukhruf/parameterized-test';

import { lockedPlans, plans } from './plan.ts';

// The oracle is pg-boss itself (ADR 0002). pg-boss runs a plan in locked() or
// transaction(), which set lock_timeout = 30000 (plans.js:4704-4716), or as a
// plain statement, which waits for a lock with no limit (lock_timeout 0). The
// parity suite cannot see this: PGlite has one connection, so no lock of
// another connection ever holds a statement there.
const pgBoss: Record<string, unknown> = pgBossPlans;

function runsLocked(name: string): boolean {
  const plan = pgBoss[name];
  assert.equal(typeof plan, 'function', `pg-boss has no plan ${name}`);
  const code = String(plan)
    .replaceAll(/\/\*[\s\S]*?\*\//g, '')
    .replaceAll(/\/\/.*$/gm, '');
  return /\b(?:locked|transaction)\(/.test(code);
}

void test.each(plans, (plan) =>
  test(`a write of the plan ${plan} waits for a lock as long as pg-boss's ${plan} does`, () => {
    assert.equal(lockedPlans.has(plan), runsLocked(plan));
  }),
);
