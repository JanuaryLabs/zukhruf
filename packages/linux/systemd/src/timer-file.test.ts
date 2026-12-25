import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { ServiceFile } from './service-file.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';
import { TimerFile, type TimerSection } from './timer-file.ts';
import type { TimerName } from './timer.ts';
import { CalendarExpression, specified } from './values.ts';

const MONDAY = new CalendarExpression(
  'Mon *-*-* 09:00:00',
  'Mon *-*-* 09:00:00',
);
const LACKS_VALUE = 'Timer unit lacks value setting. Refusing.';

function timer(name: TimerName, Timer: TimerSection) {
  return new TimerFile({ manager: 'any', name, Timer });
}

void test('a timer file has the name, the manager and the text of its definition', () => {
  const file = new TimerFile({
    manager: 'any',
    name: 'com.example.report.timer',
    Install: { WantedBy: ['timers.target'] },
    Timer: {
      Unit: 'com.example.db.service',
      RandomizedDelaySec: '5min',
      Persistent: true,
      OnCalendar: [MONDAY],
    },
    Unit: { Description: 'The weekly report' },
  });

  assert.equal(file.name, 'com.example.report.timer');
  assert.equal(file.manager, 'any');
  assert.equal(
    file.text,
    `[Unit]
Description=The weekly report

[Timer]
OnCalendar=Mon *-*-* 09:00:00
Persistent=true
RandomizedDelaySec=5min
Unit=com.example.db.service

[Install]
WantedBy=timers.target
`,
  );

  const system = new TimerFile({
    manager: 'system',
    name: 'a.timer',
    Timer: { OnActiveSec: [5] },
  });
  assert.equal(system.manager, 'system');
});

void test('a name that systemd does not take, or of another unit type, is a RangeError', () => {
  assert.throws(() => timer('a b.timer', { OnActiveSec: [5] }), RangeError);
  assert.throws(
    () =>
      new TimerFile({
        manager: 'any',
        // @ts-expect-error A timer file has the name of a timer.
        name: 'a.service',
        Timer: { OnActiveSec: [5] },
      }),
    RangeError,
  );
});

/** Each shape that the types allow. */
const TAKEN = [
  timer('calendar.timer', { OnCalendar: [MONDAY], Persistent: true }),
  timer('active.timer', { OnActiveSec: ['1h', '2h'] }),
  timer('boot.timer', { OnBootSec: ['1h'] }),
  timer('startup.timer', { OnStartupSec: ['1h'] }),
  timer('unit-active.timer', { OnUnitActiveSec: ['1h'] }),
  timer('unit-inactive.timer', { OnUnitInactiveSec: ['1h'] }),
  timer('clock.timer', { OnClockChange: true }),
  timer('timezone.timer', { OnTimezoneChange: true }),
  timer('both.timer', {
    OnCalendar: [MONDAY, new CalendarExpression('daily', '*-*-* 00:00:00')],
    OnActiveSec: ['1h'],
    OnClockChange: true,
  }),
  timer('random.timer', {
    OnCalendar: [MONDAY],
    OnActiveSec: ['1h'],
    RandomizedDelaySec: '1h',
    FixedRandomDelay: true,
    RandomizedOffsetSec: '1h',
    DeferReactivation: true,
  }),
  timer('random-active.timer', {
    OnActiveSec: ['1h'],
    RandomizedDelaySec: '1h',
    FixedRandomDelay: true,
  }),
  timer('not-fixed.timer', { OnActiveSec: ['1h'], FixedRandomDelay: false }),
  // A `boolean` that the types do not know.
  ...[true, false].map((FixedRandomDelay, index) =>
    timer(`fixed-${index}.timer`, {
      OnBootSec: ['1h'],
      RandomizedDelaySec: '1h',
      FixedRandomDelay,
    }),
  ),
  timer('wake.timer', { OnCalendar: [MONDAY], WakeSystem: true }),
  timer('target.timer', { OnCalendar: [MONDAY], Unit: 'basic.target' }),
  timer('specified.timer', {
    OnActiveSec: ['1h'],
    Unit: specified`basic.target`,
  }),
  timer('end@one.timer', {
    OnActiveSec: ['1h'],
    Unit: specified`job@%i.service`,
  }),
  timer('end@a.service.timer', {
    OnActiveSec: ['1h'],
    Unit: specified`job@%i`,
  }),
  timer('end@service.timer', { OnActiveSec: ['1h'], Unit: specified`job.%i` }),
  timer('end@vice.timer', { OnActiveSec: ['1h'], Unit: specified`job.ser%i` }),
  timer('end@serv.timer', { OnActiveSec: ['1h'], Unit: specified`job.%iice` }),
  timer('end@two.timer', { OnActiveSec: ['1h'], Unit: specified`x-%n` }),
];

/** What does not compile, and systemd takes without a word, though systemd.timer(5) says that it does nothing or is not allowed. */
const SILENT = [
  // @ts-expect-error Only a time of a calendar can pass while the timer is not active.
  timer('persistent-active.timer', {
    OnActiveSec: ['1h'],
    Persistent: true,
  }),
  // @ts-expect-error systemd.timer(5): "only has an effect on timers configured with OnCalendar=".
  timer('offset-active.timer', {
    OnActiveSec: ['1h'],
    RandomizedOffsetSec: '1h',
  }),
  // @ts-expect-error It defers a time of a calendar.
  timer('defer-active.timer', { OnActiveSec: ['1h'], DeferReactivation: true }),
  // @ts-expect-error There is no random delay to keep.
  timer('fixed-alone.timer', { OnActiveSec: ['1h'], FixedRandomDelay: true }),
  timer('timer-of-timer.timer', {
    OnActiveSec: ['1h'],
    // @ts-expect-error A timer starts no timer.
    Unit: 'calendar.timer',
  }),
];

/** What does not compile, and what systemd refuses. */
const REFUSED = [
  // @ts-expect-error A timer has a trigger.
  timer('none.timer', { AccuracySec: 5 }),
  // @ts-expect-error The list has one or more.
  timer('empty.timer', { OnCalendar: [] }),
  // @ts-expect-error `Persistent` is no trigger.
  timer('persistent.timer', { Persistent: true }),
  // @ts-expect-error `false` is no trigger.
  timer('no-clock.timer', { OnClockChange: false }),
  // @ts-expect-error `false` is no trigger here either.
  timer('no-timezone.timer', { OnTimezoneChange: false }),
];

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} loads each timer that compiles, refuses one with no trigger, and starts the service of the name of a timer, or of its Unit`, async (t) => {
    // Arrange
    const loaded = [...TAKEN, ...SILENT];
    const files = [...loaded, ...REFUSED];
    const run = [
      timer('run.timer', { OnActiveSec: ['100ms'], AccuracySec: '1us' }),
      new ServiceFile({
        manager: 'any',
        name: 'run.service',
        Service: { Type: 'oneshot', ExecStart: [['/bin/touch', '/run/ran']] },
      }),
      timer('each@.timer', {
        OnActiveSec: ['100ms'],
        AccuracySec: '1us',
        Unit: specified`each-job@%i.service`,
      }),
      new ServiceFile({
        manager: 'any',
        name: 'each-job@.service',
        Service: {
          Type: 'oneshot',
          ExecStart: [['/bin/touch', specified`/run/ran-%i`]],
        },
      }),
    ];
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, [...files, ...run]);

    // Act
    const answers = await verdicts(machine, files);
    const ran = await machine.exec({
      Cmd: [
        'sh',
        '-c',
        "systemctl start run.timer each@one.timer && timeout 20 sh -c 'until [ -e /run/ran ] && [ -e /run/ran-one ]; do sleep 0.1; done'",
      ],
      ...ROOT,
    });

    // Assert
    assert.deepEqual(answers, [
      ...loaded.map(({ name }) => ({ name, says: [], state: 'loaded' })),
      ...REFUSED.map(({ name }) => ({
        name,
        says: [LACKS_VALUE],
        state: 'bad-setting',
      })),
    ]);
    assert.equal(ran.exitCode, 0, ran.output);
  }),
);
