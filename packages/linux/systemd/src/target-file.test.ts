import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { TargetFile } from './target-file.ts';
import {
  DISTRIBUTIONS,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';

void test('a target file has the name, the manager and the text of its definition', () => {
  const file = new TargetFile({
    manager: 'system',
    name: 'com.example.target',
    Install: { WantedBy: ['multi-user.target'] },
    Unit: {
      Wants: ['com.example.db.service'],
      SurviveFinalKillSignal: true,
      Description: 'Everything of com.example',
    },
  });

  assert.equal(file.name, 'com.example.target');
  assert.equal(file.manager, 'system');
  assert.equal(
    file.text,
    `[Unit]
Description=Everything of com.example
SurviveFinalKillSignal=true
Wants=com.example.db.service

[Install]
WantedBy=multi-user.target
`,
  );
});

void test('a name that systemd does not take, or of another unit type, is a RangeError', () => {
  assert.throws(
    () => new TargetFile({ manager: 'any', name: 'a b.target' }),
    RangeError,
  );
  assert.throws(
    () =>
      new TargetFile({
        manager: 'any',
        // @ts-expect-error A target file has the name of a target.
        name: 'a.service',
      }),
    RangeError,
  );
});

void test('a target has no section of its own, and no key of the system manager for any manager', () => {
  const refused = () => [
    new TargetFile({
      manager: 'any',
      name: 'a.target',
      // @ts-expect-error systemd.target(5): the options are those of [Unit] and [Install].
      Target: {},
    }),
    new TargetFile({
      manager: 'any',
      name: 'a.target',
      // @ts-expect-error A user manager does not have the last kill of a shutdown.
      Unit: { SurviveFinalKillSignal: true },
    }),
  ];

  assert.equal(typeof refused, 'function');
});

void test('a key of [Unit] that needs a failed state or a start limit does not compile, and OnFailure does, because a dependency that fails starts it', () => {
  const taken = {
    OnFailure: ['b.service'],
    OnFailureJobMode: 'fail',
    SuccessAction: 'none',
    JobTimeoutAction: 'none',
  } as const;
  const { text } = new TargetFile({
    manager: 'any',
    name: 'a.target',
    Unit: taken,
  });
  const refused = () =>
    new TargetFile({
      manager: 'any',
      name: 'a.target',
      Unit: {
        ...taken,
        // @ts-expect-error A target has no failed state.
        FailureAction: 'exit',
        // @ts-expect-error A target has no failed state.
        FailureActionExitStatus: 3,
        // @ts-expect-error A target has no start limit.
        StartLimitIntervalSec: '1h',
        // @ts-expect-error A target has no start limit.
        StartLimitBurst: 1,
        // @ts-expect-error A target has no start limit.
        StartLimitAction: 'none',
      },
    });

  assert.match(text, /^OnFailure=b\.service$/m);
  assert.equal(typeof refused, 'function');
});

void test('DefaultInstance compiles only for a template', () => {
  const Install = { WantedBy: ['a.target'], DefaultInstance: 'main' } as const;
  const { text } = new TargetFile({
    manager: 'any',
    name: 'a@.target',
    Install,
  });
  const refused = () => [
    // @ts-expect-error systemd ignores it in a unit that is no template, and does not say so.
    new TargetFile({ manager: 'any', name: 'a.target', Install }),
    // @ts-expect-error The same for one instance.
    new TargetFile({ manager: 'any', name: 'a@b.target', Install }),
  ];

  assert.match(text, /^DefaultInstance=main$/m);
  assert.equal(typeof refused, 'function');
});

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} loads a target with no key, and one with each section`, async (t) => {
    // Arrange
    const files = [
      new TargetFile({ manager: 'any', name: 'empty.target' }),
      new TargetFile({
        manager: 'any',
        name: 'full.target',
        Unit: { Description: 'All', OnFailure: ['empty.target'] },
        Install: { WantedBy: ['multi-user.target'] },
      }),
    ];
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, files);

    // Act
    const answers = await verdicts(machine, files);

    // Assert
    assert.deepEqual(answers, [
      { name: 'empty.target', says: [], state: 'loaded' },
      { name: 'full.target', says: [], state: 'loaded' },
    ]);
  }),
);
