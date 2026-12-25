import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Device } from './device.ts';
import { Manager } from './manager.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  runProgram,
  startMachine,
} from './testing/machine.ts';

// systemd sees no device in a container.
void test.each(DISTRIBUTIONS, (distribution) =>
  test(`state() of a device that is not there is loaded and has no sysfsPath, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
        import assert from 'node:assert/strict';
        import { Device, Manager } from '@zukhruf/systemd';
        const manager = new Manager(['--system'], { env: process.env, clock: globalThis });
        const device = new Device(manager, 'dev-sdb1.device');
        assert.deepEqual(await device.state(), { loadState: 'loaded', activeState: 'inactive', subState: 'dead', unitFileState: undefined, sysfsPath: undefined });
        assert.deepEqual(await device.show(['CanStart', 'SysFSPath']), { CanStart: 'no', SysFSPath: '' });
      `,
    );
  }),
);

void test('a device has no verb: a start and a stop only wait for the hardware', () => {
  const options = { env: {}, clock: globalThis };
  const device = new Device(new Manager(['--system'], options), 'a.device');
  const verbs = ['start', 'stop', 'restart', 'kill', 'freeze', 'resetFailed'];
  assert.deepEqual(
    verbs.filter((verb) => verb in device),
    [],
  );
});

void test('a limit of a device does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const device = new Device(new Manager(['--system'], options), 'a.device');
  const refused = [
    // @ts-expect-error "Unknown assignment: MemoryMax=64M"
    () => device.setProperties({ MemoryMax: '64M' }),
    // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=eth0"
    () => device.setProperties({ RestrictNetworkInterfaces: ['eth0'] }),
    // @ts-expect-error "Unknown assignment: ManagedOOMSwap=kill"
    () => device.setProperties({ ManagedOOMSwap: 'kill' }),
  ];
  assert.equal(refused.length, 3);
});
