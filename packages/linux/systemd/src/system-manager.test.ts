import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DropInFile } from './drop-in-file.ts';
import { ServiceFile } from './service-file.ts';
import { SystemManager } from './system-manager.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a user who is not root reads the folder and its drop-ins, and each install and uninstall rejects with PermissionDeniedError, before and after the first install of root, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles([
      {
        path: '/etc/systemd/system/a.service',
        data: '[Service]\nExecStart=/bin/true\n',
        mode: 0o644,
      },
      {
        path: '/etc/systemd/system/a.service.d/10-a.conf',
        data: '[Unit]\nDescription=a\n',
        mode: 0o644,
      },
    ]);

    const asRunner = `
      import assert from 'node:assert/strict';
      import { PermissionDeniedError, SystemManager } from '@zukhruf/systemd';
      const manager = new SystemManager({ env: process.env, clock: globalThis });
      const denied = (code) => (error) =>
        error instanceof PermissionDeniedError && error.cause.code === code;

      assert.deepEqual(await manager.installed(), ['a.service']);
      await assert.rejects(
        manager.install([{ manager: 'any', name: 'b.service', text: '[Service]\\nExecStart=/bin/true\\n' }]),
        denied('EACCES'),
      );
      // The same file, so there would be nothing to do but the lock.
      await assert.rejects(
        manager.install([{ manager: 'any', name: 'a.service', text: '[Service]\\nExecStart=/bin/true\\n' }]),
        denied('EACCES'),
      );
      await assert.rejects(manager.uninstall(['a.service']), denied('EACCES'));
      assert.deepEqual(await manager.installed(), ['a.service']);
      const dropIn = { unit: 'a.service', name: '10-a.conf' };
      await assert.rejects(manager.installDropIns([{ ...dropIn, manager: 'any', text: '' }]), denied('EACCES'));
      // The same drop-in too.
      await assert.rejects(manager.installDropIns([{ ...dropIn, manager: 'any', text: '[Unit]\\nDescription=a\\n' }]), denied('EACCES'));
      await assert.rejects(manager.uninstallDropIns([dropIn]), denied('EACCES'));
      assert.deepEqual(await manager.installedDropIns(), [dropIn]);
    `;

    // Act and assert
    await runProgram(machine, RUNNER, asRunner);
    // It makes the folder of the lock, which only root can enter.
    await runProgram(
      machine,
      ROOT,
      `
      import { SystemManager } from '@zukhruf/systemd';
      const manager = new SystemManager({ env: process.env, clock: globalThis });
      await manager.uninstall(['nope.service']);
    `,
    );
    await runProgram(machine, RUNNER, asRunner);
  }),
);

void test('folder() is the one of systemd.unit(5), and asks no program', async () => {
  // Arrange
  const manager = new SystemManager({ env: {}, clock: globalThis });

  // Act
  const folders = [
    await manager.folder(),
    await manager.folder({ runtime: true }),
  ];

  // Assert
  assert.deepEqual(folders, ['/etc/systemd/system', '/run/systemd/system']);
});

void test('a system manager takes a file and a drop-in for each manager, and those for a system manager', () => {
  const service = { Type: 'exec', ExecStart: ['/bin/true'] } as const;
  const accepted = (manager: SystemManager) => [
    manager.install([
      new ServiceFile({ manager: 'any', name: 'a.service', Service: service }),
      new ServiceFile({
        manager: 'system',
        name: 'b.service',
        Service: { ...service, User: 'nobody' },
      }),
    ]),
    manager.installDropIns([
      new DropInFile({ manager: 'any', unit: 'service', name: 'a.conf' }),
      new DropInFile({
        manager: 'system',
        unit: 'data.swap',
        name: 'a.conf',
        Swap: { Priority: 5 },
      }),
    ]),
  ];
  assert.equal(typeof accepted, 'function');
});
