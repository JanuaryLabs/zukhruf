import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DeviceFile } from './device-file.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';

void test('a device file has the name of its device, the manager and the text of its definition', () => {
  const file = new DeviceFile({
    manager: 'any',
    device: '/dev/disk/by-label/my-data',
    Unit: { Wants: ['mnt-data.mount'], Description: 'The disk' },
  });

  assert.equal(file.name, 'dev-disk-by\\x2dlabel-my\\x2ddata.device');
  assert.equal(file.manager, 'any');
  assert.equal(
    file.text,
    '[Unit]\nDescription=The disk\nWants=mnt-data.mount\n',
  );

  const system = new DeviceFile({ manager: 'system', device: '/dev/sda1' });
  assert.equal(system.manager, 'system');
});

void test('a path that gives no name of a unit is a RangeError that names the key and not the path', () => {
  assert.throws(
    () => new DeviceFile({ manager: 'any', device: '/secret/../a' }),
    {
      name: 'RangeError',
      message: 'device has a ".." after a folder',
    },
  );
});

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} reads the settings of a device under the name that the class makes, and ignores its OnFailure`, async (t) => {
    // Arrange
    const taken = new DeviceFile({
      manager: 'any',
      device: '/dev/disk/by-label/my data',
      Unit: { Wants: ['basic.target'] },
    });
    const ignored = new DeviceFile({
      manager: 'any',
      device: '/dev/sdz9',
      // @ts-expect-error A device cannot fail.
      Unit: { OnFailure: ['basic.target'] },
    });
    const long = new DeviceFile({
      manager: 'any',
      device: `/dev/${'d'.repeat(250)}`,
    });
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, [taken, ignored, long]);

    // Act
    const answers = await verdicts(machine, [taken, ignored, long]);
    const named = await machine.exec({
      Cmd: [
        'systemctl',
        'show',
        '-p',
        'Id',
        '--value',
        '--',
        `/dev/${'d'.repeat(250)}`,
      ],
      ...ROOT,
    });
    const escaped = await machine.exec({
      Cmd: [
        'systemd-escape',
        '--path',
        '--suffix=device',
        '/dev/disk/by-label/my data',
      ],
      ...ROOT,
    });
    const shown = await machine.exec({
      Cmd: ['systemctl', 'show', '-p', 'Wants', '--value', '--', taken.name],
      ...ROOT,
    });

    // Assert
    assert.deepEqual(answers, [
      { name: taken.name, says: [], state: 'loaded' },
      {
        name: ignored.name,
        says: [
          'Requested dependency OnFailure=basic.target ignored (device units cannot fail).',
        ],
        state: 'loaded',
      },
      { name: long.name, says: [], state: 'loaded' },
    ]);
    assert.equal(named.output.trim(), long.name);
    assert.equal(escaped.output.trim(), taken.name);
    assert.equal(shown.output.trim(), 'basic.target');
  }),
);

void test('a key of [Unit] that needs a failure or a start limit does not compile', () => {
  const refused = () =>
    new DeviceFile({
      manager: 'any',
      device: '/dev/sda1',
      Unit: {
        JobTimeoutAction: 'none',
        SuccessAction: 'none',
        // @ts-expect-error A device cannot fail.
        OnFailureJobMode: 'fail',
        // @ts-expect-error A device cannot fail.
        FailureAction: 'exit',
        // @ts-expect-error A device cannot fail.
        FailureActionExitStatus: 3,
        // @ts-expect-error A device has no start limit.
        StartLimitIntervalSec: '1h',
        // @ts-expect-error A device has no start limit.
        StartLimitBurst: 1,
        // @ts-expect-error A device has no start limit.
        StartLimitAction: 'none',
      },
    });

  assert.equal(typeof refused, 'function');
});

void test('a section of its own does not compile, because a device has none', () => {
  const refused = () =>
    new DeviceFile({
      manager: 'any',
      device: '/dev/sda1',
      // @ts-expect-error systemd.device(5) has no section [Device].
      Device: {},
    });

  assert.equal(typeof refused, 'function');
});
