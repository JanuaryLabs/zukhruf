import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import { Mount } from './mount.ts';
import { proveOnMachine } from './testing/handle-rows.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './testing/machine.ts';

// The machine is a container that may not mount: /run/lock is mounted from its start, and each job on a mount fails.
void test.each(DISTRIBUTIONS, (distribution) =>
  test(`state() of a mount gives what is mounted, or what the file says, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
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
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`setProperties() changes a mount that is not active, and kill() and clean() reject with the words of systemd when there is nothing for them, on systemd ${distribution.release}`, (t) =>
    proveOnMachine(
      distribution,
      {
        running: SYSTEM_MANAGER,
        files: [
          {
            name: 'mnt-a.mount',
            text: '[Mount]\nWhat=/dev/disk/by-label/data\nWhere=/mnt/a\nType=ext4\n',
          },
        ],
        module: `
          const stopped = new systemd.Mount(manager, 'mnt-a.mount');
          await stopped.setProperties({ MemoryMax: '64M' }, { runtime: true });
          assert.deepEqual(await stopped.show(['ActiveState', 'MemoryMax']), { ActiveState: 'inactive', MemoryMax: '67108864' });
          await assert.rejects(stopped.clean(['state']), { name: 'ProgramFailedError', stderr: /No matching resources found/ });
          const mounted = new systemd.Mount(manager, 'run-lock.mount');
          await assert.rejects(mounted.clean(['state']), { name: 'ProgramFailedError', stderr: /Unit is not inactive/ });
          await assert.rejects(mounted.kill('SIGCONT', { whom: 'control' }), { name: 'ProgramFailedError', stderr: /No control process to kill/ });
        `,
      },
      t.signal,
    )),
);

void test('a call that systemd refuses for each mount does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const mount = new Mount(new Manager(['--system'], options), 'a.mount');
  const refused = [
    // @ts-expect-error "Isolate is only valid for start."
    () => mount.reload({ jobMode: 'isolate' }),
    // @ts-expect-error "--job-mode=triggering is only valid for stop."
    () => mount.reload({ jobMode: 'triggering' }),
    // @ts-expect-error "--job-mode=restart-dependencies is only valid for start."
    () => mount.reload({ jobMode: 'restart-dependencies' }),
  ];
  assert.equal(refused.length, 3);
});
