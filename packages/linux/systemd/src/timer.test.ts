import { test } from '@zukhruf/parameterized-test';

import { type HandleRow, proveOnMachine } from './testing/handle-rows.ts';
import { RUNNER_MANAGER, SYSTEM_MANAGER } from './testing/machine.ts';

/** What each module of this file also gets. */
const IMPORTS = `import { access } from 'node:fs/promises';`;

/** What a timer of the tests starts. */
const ONCE = {
  name: 'once.service',
  text: '[Service]\nType=oneshot\nExecStart=true\n',
};

const OUTCOMES: HandleRow[] = [
  {
    outcome:
      'state() gives the next time of a calendar timer to the microsecond, and none after a stop',
    running: RUNNER_MANAGER,
    files: [
      ONCE,
      {
        name: 'c.timer',
        text: '[Timer]\nUnit=once.service\nOnCalendar=2099-02-03 04:05:06.789012 UTC\n',
      },
    ],
    module: `
      const timer = new systemd.Timer(manager, 'c.timer');
      const base = { loadState: 'loaded', unitFileState: 'static', result: 'success', lastTrigger: undefined };
      const none = { calendar: undefined, monotonic: undefined };
      assert.deepEqual(await timer.state(), { ...base, activeState: 'inactive', subState: 'dead', nextElapse: none });
      await timer.start();
      const { nextElapse, ...state } = await timer.state();
      assert.deepEqual(state, { ...base, activeState: 'active', subState: 'waiting' });
      assert.equal(nextElapse.calendar.toString(), '2099-02-03T04:05:06.789012Z');
      assert.equal(nextElapse.monotonic, undefined);
      await timer.stop();
      assert.deepEqual((await timer.state()).nextElapse, none);
    `,
  },
  {
    outcome:
      'state() gives the next time of a monotonic timer on CLOCK_MONOTONIC, also after more than a year, and both times of a timer with both',
    running: RUNNER_MANAGER,
    files: [
      ONCE,
      {
        name: 'm.timer',
        text: '[Timer]\nUnit=once.service\nOnActiveSec=1h\n',
      },
      {
        name: 'y.timer',
        text: '[Timer]\nUnit=once.service\nOnActiveSec=800d\n',
      },
      {
        name: 'b.timer',
        text: '[Timer]\nUnit=once.service\nOnActiveSec=1h\nOnCalendar=2099-01-01 UTC\n',
      },
    ],
    module: `
      const near = async (name, seconds) => {
        const timer = new systemd.Timer(manager, name);
        const before = Number(process.hrtime.bigint()) / 1e9;
        await timer.start();
        const after = Number(process.hrtime.bigint()) / 1e9;
        const { nextElapse } = await timer.state();
        const next = nextElapse.monotonic.total('seconds');
        assert.ok(next >= before + seconds && next <= after + seconds, [before, next, after].join(' '));
        return nextElapse;
      };
      const hour = await near('m.timer', 3600);
      assert.equal(hour.calendar, undefined);
      await near('y.timer', 800 * 86400);
      const both = await near('b.timer', 3600);
      assert.equal(both.calendar.toString(), '2099-01-01T00:00:00Z');
    `,
  },
  {
    outcome:
      'cleanState() makes a persistent timer forget, and rejects for one that keeps nothing',
    running: SYSTEM_MANAGER,
    files: [
      ONCE,
      {
        name: 'p.timer',
        text: '[Timer]\nUnit=once.service\nOnCalendar=2099-01-01\nPersistent=true\n',
      },
      {
        name: 'q.timer',
        text: '[Timer]\nUnit=once.service\nOnCalendar=2099-01-01\n',
      },
    ],
    module: `
      const kept = '/var/lib/systemd/timers/stamp-p.timer';
      const timer = new systemd.Timer(manager, 'p.timer');
      await timer.start();
      await timer.stop();
      await access(kept);
      await timer.cleanState();
      await assert.rejects(access(kept), { code: 'ENOENT' });
      const plain = new systemd.Timer(manager, 'q.timer');
      await assert.rejects(plain.cleanState(), systemd.ProgramFailedError);
      await assert.rejects(new systemd.Timer(manager, 'nope.timer').cleanState(), systemd.UnitNotFoundError);
    `,
  },
];

void test.each(OUTCOMES, ({ outcome, running, files, module }) =>
  test(outcome, (t) =>
    proveOnMachine({ running, files, module: IMPORTS + module }, t.signal),
  ),
);
