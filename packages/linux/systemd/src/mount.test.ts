import { test } from '@zukhruf/parameterized-test';

import {
  DEBIAN,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './testing/machine.ts';

// The machine is a container that may not mount: /run/lock is mounted from its start, and each job on a mount fails.
void test('state() of a mount gives what is mounted, or what the file says', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);
  await loadUnitFiles(machine, SYSTEM_MANAGER, [
    {
      name: 'run-lock.mount',
      text: '[Mount]\nWhat=/dev/other\nWhere=/run/lock\nType=tmpfs\n',
    },
    {
      name: 'mnt-a\\x20b.mount',
      text: '[Mount]\nWhat=/dev/disk/by-label/data\nWhere=/mnt/a b\nType=ext4\n',
    },
    { name: 'wrong.mount', text: '[Mount]\nWhat=tmpfs\nWhere=/mnt/other\n' },
  ]);

  // Act and assert
  await runProgram(
    machine,
    ROOT,
    `
        import assert from 'node:assert/strict';
        import { Manager, Mount, ProgramFailedError, UnitRefusedError } from '@zukhruf/systemd';
        const manager = new Manager(['--system'], { env: process.env, clock: globalThis });

        const mounted = new Mount(manager, 'run-lock.mount');
        const active = { loadState: 'loaded', activeState: 'active', subState: 'mounted', unitFileState: 'static', result: 'success', what: 'tmpfs', where: '/run/lock' };
        assert.deepEqual(await mounted.state(), active);
        await assert.rejects(mounted.reload({ jobMode: 'fail' }), (error) => {
          assert.ok(error instanceof ProgramFailedError, error);
          assert.deepEqual(error.args.slice(3), ['reload', '--job-mode=fail', '--', 'run-lock.mount']);
          return true;
        });
        assert.deepEqual(await mounted.state(), active);
        assert.deepEqual(await mounted.show(['ReloadResult']), { ReloadResult: 'exit-code' });
        await assert.rejects(mounted.stop(), ProgramFailedError);
        assert.deepEqual(await mounted.state(), { ...active, result: 'exit-code' });

        const stopped = new Mount(manager, 'mnt-a\\\\x20b.mount');
        assert.deepEqual(await stopped.state(), { ...active, activeState: 'inactive', subState: 'dead', what: '/dev/disk/by-label/data', where: '/mnt/a b' });
        await assert.rejects(stopped.reload(), (error) => {
          assert.ok(error instanceof ProgramFailedError, error);
          assert.match(error.stderr, /is not active, cannot reload/);
          return true;
        });

        const wrong = new Mount(manager, 'wrong.mount');
        assert.equal((await wrong.state()).loadState, 'bad-setting');
        await assert.rejects(wrong.start(), UnitRefusedError);
      `,
  );
});
