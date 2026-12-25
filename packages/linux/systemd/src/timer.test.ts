import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import { type HandleRow, proveOnMachine } from './testing/handle-rows.ts';
import {
  DISTRIBUTIONS,
  RUNNER_MANAGER,
  SYSTEM_MANAGER,
} from './testing/machine.ts';
import { Timer } from './timer.ts';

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
      'state() of a timer that started its unit has the time of it, and no next one',
    running: SYSTEM_MANAGER,
    files: [
      ONCE,
      {
        name: 'f.timer',
        text: '[Timer]\nUnit=once.service\nOnActiveSec=100ms\nAccuracySec=1us\n',
      },
    ],
    module: `
      const timer = new systemd.Timer(manager, 'f.timer');
      const before = Temporal.Now.instant();
      await timer.start();
      const state = await waitForState(timer, { subState: 'elapsed' });
      assert.deepEqual(state.nextElapse, { calendar: undefined, monotonic: undefined });
      assert.ok(Temporal.Instant.compare(state.lastTrigger, before) > 0);
      assert.ok(Temporal.Instant.compare(state.lastTrigger, Temporal.Now.instant()) < 0);
    `,
  },
  {
    outcome:
      'state() of a persistent timer that started twice has the time of its first start, though its unit never ran',
    running: SYSTEM_MANAGER,
    files: [
      ONCE,
      {
        name: 'p.timer',
        text: '[Timer]\nUnit=once.service\nOnCalendar=2099-01-01 UTC\nPersistent=true\n',
      },
    ],
    module: `
      const timer = new systemd.Timer(manager, 'p.timer');
      await timer.start();
      assert.equal((await timer.state()).lastTrigger, undefined);
      await timer.stop();
      await timer.start();
      const { subState, lastTrigger } = await timer.state();
      assert.equal(subState, 'waiting');
      assert.ok(lastTrigger instanceof Temporal.Instant, String(lastTrigger));
      assert.deepEqual(await new systemd.Service(manager, 'once.service').show(['ExecMainStartTimestamp']), { ExecMainStartTimestamp: '' });
    `,
  },
  {
    outcome:
      'state() of a calendar timer whose unit runs has no next time, though one comes',
    running: RUNNER_MANAGER,
    files: [
      {
        name: 'once.service',
        text: '[Service]\nType=oneshot\nExecStart=sleep infinity\n',
      },
      {
        name: 's.timer',
        text: '[Timer]\nUnit=once.service\nOnCalendar=*:*:*\nAccuracySec=1us\n',
      },
    ],
    module: `
      const timer = new systemd.Timer(manager, 's.timer');
      await timer.start();
      const running = await waitForState(timer, { subState: 'running' });
      assert.equal(running.activeState, 'active');
      assert.deepEqual(running.nextElapse, { calendar: undefined, monotonic: undefined });
      await new systemd.Service(manager, 'once.service').kill('SIGKILL');
      const waiting = await waitForState(timer, { subState: 'waiting' });
      assert.ok(waiting.nextElapse.calendar instanceof Temporal.Instant);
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

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    OUTCOMES.map((row) => ({ ...row, distribution })),
  ),
  ({ outcome, running, files, module, distribution }) =>
    test(`${outcome}, on systemd ${distribution.release}`, (t) =>
      proveOnMachine(
        distribution,
        { running, files, module: IMPORTS + module },
        t.signal,
      )),
);

void test('a limit of a timer does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const timer = new Timer(new Manager(['--system'], options), 'a.timer');
  const refused = [
    // @ts-expect-error "Unknown assignment: MemoryMax=64M"
    () => timer.setProperties({ MemoryMax: '64M' }),
    // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=eth0"
    () => timer.setProperties({ RestrictNetworkInterfaces: ['eth0'] }),
    // @ts-expect-error "Unknown assignment: ManagedOOMSwap=kill"
    () => timer.setProperties({ ManagedOOMSwap: 'kill' }),
  ];
  assert.equal(refused.length, 3);
});
