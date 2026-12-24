import { test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-current-date.ts';

const reported = (code: string, ...reads: string[]) => ({
  code,
  errors: reads.map((read) => ({ messageId: 'matched', data: { read } })),
});

test('no-current-date reports a date of the real clock that a test uses as it is', () => {
  typescriptRuleTester().run('no-current-date', rule, {
    valid: [
      // A constant, and a clock that starts at one.
      `const row = { createdAt: new Date('2026-01-01') };`,
      `const clock = new TestClock(t, Date.UTC(2026, 0, 1));`,
      `const row = { createdAt: clock.Date.now() };`,
      `const at = Temporal.Instant.from('2026-01-01T00:00:00Z');`,
      `const at = new Date(clock.Date.now());`,
      // A type reads no date.
      `let at: Date; let now: typeof Date.now;`,
      // A local binding with the name of a global.
      `import { Date } from './fake-date.ts';\nconst row = { createdAt: Date.now(), updatedAt: new Date() };`,
      `function at(Date: DateConstructor) { return [Date.now(), new Date()]; }`,
      `import { Temporal } from './fake-temporal.ts';\nsave(Temporal.Now.instant());`,
    ],
    invalid: [
      reported(`const row = { createdAt: Date.now() };`, 'Date.now()'),
      reported(`const row = { createdAt: new Date() };`, 'new Date()'),
      reported(`const clock = new TestClock(t, Date.now());`, 'Date.now()'),
      reported(`save(Date['now']());`, `Date['now']()`),
      // One read, and one report.
      reported(`save(new Date(Date.now()));`, 'new Date(Date.now())'),
      reported(`save(Temporal.Now.instant());`, 'Temporal.Now.instant()'),
      reported(
        `save(Temporal.Now.plainDateISO('UTC'));`,
        `Temporal.Now.plainDateISO('UTC')`,
      ),
      // Date.now given as a clock.
      reported(`const store = open({ now: Date.now });`, 'Date.now'),
      reported(`const store = open(Date.now);`, 'Date.now'),
      reported(`clock.now = Date.now;`, 'Date.now'),
      reported(`const store = open({ now: () => Date.now() });`, 'Date.now()'),
      // A cast changes no date.
      reported(`save(new Date() as Stamp);`, 'new Date()'),
      // A variable that the test only passes on.
      reported(`const now = new Date();\nsave({ at: now });`, 'new Date()'),
      reported(`let now;\nnow = Date.now();\nsave({ at: now });`, 'Date.now()'),
      reported(
        `const now = Date.now();\nsave({ from: now - 1000, to: now + 60 * 1000 });`,
        'Date.now()',
      ),
      reported(
        `const row = { from: Date.now(), to: new Date() };`,
        'Date.now()',
        'new Date()',
      ),
    ],
  });
});

test('no-current-date reports each member of Temporal.Now that reads the clock, and passes timeZoneId, which reads the zone of the machine', () => {
  const clockReads = Object.getOwnPropertyNames(Temporal.Now)
    .filter((member) => member !== 'timeZoneId')
    .map((member) => `Temporal.Now.${member}()`);

  typescriptRuleTester().run('no-current-date', rule, {
    valid: [
      `const zone = Temporal.Now.timeZoneId();\nsave({ zone });`,
      `save(Temporal.Now['timeZoneId']());`,
    ],
    invalid: [
      ...clockReads.map((read) => reported(`save(${read});`, read)),
      // The zone passes, and the date read in it does not.
      reported(
        `save(Temporal.Now.zonedDateTimeISO(Temporal.Now.timeZoneId()));`,
        'Temporal.Now.zonedDateTimeISO(Temporal.Now.timeZoneId())',
      ),
    ],
  });
});

test('no-current-date passes a read that the test works with, and a time that it measures with', () => {
  typescriptRuleTester().run('no-current-date', rule, {
    valid: [
      `const since = Date.now() - 1000;`,
      `total += Date.now();`,
      `assert.ok(row.at <= Date.now());`,
      `const year = new Date().getUTCFullYear();`,
      `save(new Date().toISOString());`,
      `const ms = Temporal.Now.instant().epochMilliseconds;`,
      'const name = `run-${Date.now()}`;',
      // The start of a measured duration.
      `const started = Date.now();\nawait run();\nconst elapsed = Date.now() - started;`,
      `let started;\nstarted = Date.now();\nconst elapsed = Date.now() - started;`,
      `const started = new Date();\nconst elapsed = Date.now() - started.getTime();`,
      // A time that something outside the test compares with.
      `const before = Date.now();\nassert.ok(row.at >= before);`,
      `const before = new Date();\nassert.ok(before! < row.at);`,
    ],
    invalid: [],
  });
});

test('no-current-date passes Date.now that a file saves in a variable, and a write of Date.now', () => {
  typescriptRuleTester().run('no-current-date', rule, {
    valid: [
      `const realNow = Date.now;\nDate.now = () => clocks.getStore()?.now() ?? realNow();`,
      `let realNow;\nrealNow = Date.now;`,
    ],
    invalid: [],
  });
});

test('no-current-date reports a read in a test that mocks the global Date, because the mock reaches the tests beside it', () => {
  typescriptRuleTester().run('no-current-date', rule, {
    valid: [],
    invalid: [
      reported(
        `test('x', (t) => { t.mock.timers.enable({ apis: ['Date'], now: 0 }); save(new Date()); });`,
        'new Date()',
      ),
    ],
  });
});
