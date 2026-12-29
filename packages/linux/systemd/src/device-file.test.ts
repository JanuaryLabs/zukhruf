import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DeviceFile } from './device-file.ts';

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
