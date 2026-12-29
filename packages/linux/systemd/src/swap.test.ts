import { test } from '@zukhruf/parameterized-test';

import {
  DEBIAN,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './testing/machine.ts';

// systemd starts no swap in a container.
void test('state() of a swap gives the path of its file or its device, also after a start that systemd refused', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);
  await loadUnitFiles(machine, SYSTEM_MANAGER, [
    { name: 'var-a.swap', text: '[Swap]\nWhat=/var/a\n' },
    {
      name: 'dev-disk-by\\x2dlabel-sw.swap',
      text: '[Swap]\nWhat=LABEL=sw\n',
    },
    { name: 'wrong.swap', text: '[Swap]\nWhat=/var/other\n' },
    // With no What, the path comes from the name, and this one has a newline.
    { name: 'var-a\\x0ab.swap', text: '[Swap]\nPriority=1\n' },
  ]);

  // Act and assert
  await runProgram(
    machine,
    ROOT,
    `
        import assert from 'node:assert/strict';
        import { Manager, ProgramFailedError, Swap, UnitRefusedError } from '@zukhruf/systemd';
        const manager = new Manager(['--system'], { env: process.env, clock: globalThis });

        const swap = new Swap(manager, 'var-a.swap');
        const stopped = { loadState: 'loaded', activeState: 'inactive', subState: 'dead', unitFileState: 'static', result: 'success', what: '/var/a' };
        assert.deepEqual(await swap.state(), stopped);
        await assert.rejects(swap.start(), (error) => {
          assert.ok(error instanceof ProgramFailedError, error);
          assert.match(error.stderr, /not supported on this system/);
          return true;
        });
        assert.deepEqual(await swap.state(), stopped);
        assert.deepEqual(await new Swap(manager, 'dev-disk-by\\\\x2dlabel-sw.swap').state(), { ...stopped, what: '/dev/disk/by-label/sw' });
        assert.deepEqual(await new Swap(manager, 'var-a\\\\x0ab.swap').state(), { ...stopped, what: undefined });
        const wrong = new Swap(manager, 'wrong.swap');
        assert.equal((await wrong.state()).loadState, 'bad-setting');
        await assert.rejects(wrong.start(), UnitRefusedError);
      `,
  );
});
