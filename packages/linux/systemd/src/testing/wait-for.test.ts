import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { WAIT_FOR } from './wait-for.ts';

/** `check` puts each error that it throws in `thrown`, and `cause` is what the wait gives as its cause. */
const CHECKS: { what: string; check: string; cause: string }[] = [
  {
    // It never leaves the microtask queue, so with no pause between the calls the minute never ends.
    what: 'throws at each call',
    check:
      '() => { if (thrown.length > 10_000) process.exit(2); throw thrown[thrown.push(new Error(`call ${thrown.length}`)) - 1]; }',
    cause: 'thrown.at(-1)',
  },
  {
    what: 'throws once and then never ends',
    check:
      "() => { if (thrown.length > 0) return new Promise(() => {}); thrown.push(new Error('the first call')); throw thrown[0]; }",
    cause: 'thrown[0]',
  },
  {
    what: 'never ends',
    check: '() => new Promise(() => {})',
    cause: "'The check did not end.'",
  },
];

void test.each(CHECKS, ({ what, check, cause }) =>
  test(`waitFor() ends after a minute, with the text of the check and its last error, for a check that ${what}`, async () => {
    // A process of its own, as in a machine: the mocked clock is global.
    const run = await new Command(
      process.execPath,
      ['--input-type=module', '-'],
      { env: {}, clock: globalThis },
    ).run({
      input: `
        ${WAIT_FOR}
        import assert from 'node:assert/strict';
        import { mock } from 'node:test';
        import { setImmediate as nextTurn } from 'node:timers/promises';
        mock.timers.enable({ apis: ['setTimeout', 'AbortSignal.timeout'] });
        const thrown = [];
        const check = ${check};
        const rejected = assert.rejects(waitFor(check), (error) => {
          assert.ok(error.message.includes(String(check)), error.message);
          assert.equal(error.cause, ${cause});
          return true;
        });
        for (let elapsed = 0; elapsed <= 60_000; elapsed += 50) {
          await nextTurn();
          mock.timers.tick(50);
        }
        await rejected;
      `,
    });

    assert.equal(run.exitCode, 0, run.output);
  }),
);
