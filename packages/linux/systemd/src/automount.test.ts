import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Automount } from './automount.ts';
import { Manager } from './manager.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './testing/machine.ts';

// A container has no autofs, so no automount starts here.
void test.each(DISTRIBUTIONS, (distribution) =>
  test(`state() of an automount gives its folder, also after a start that systemd refused, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, [
      {
        name: 'mnt-a.mount',
        text: '[Mount]\nWhat=tmpfs\nWhere=/mnt/a\nType=tmpfs\n',
      },
      { name: 'mnt-a.automount', text: '[Automount]\nWhere=/mnt/a\n' },
      // With no Where, the path comes from the name, and this one has a newline.
      { name: 'mnt-a\\x0ab.mount', text: '[Mount]\nWhat=tmpfs\n' },
      {
        name: 'mnt-a\\x0ab.automount',
        text: '[Automount]\nDirectoryMode=0755\n',
      },
    ]);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
        import assert from 'node:assert/strict';
        import { Automount, Manager, ProgramFailedError } from '@zukhruf/systemd';
        const manager = new Manager(['--system'], { env: process.env, clock: globalThis });

        const automount = new Automount(manager, 'mnt-a.automount');
        const stopped = { loadState: 'loaded', activeState: 'inactive', subState: 'dead', unitFileState: 'static', result: 'success', where: '/mnt/a' };
        assert.deepEqual(await automount.state(), stopped);
        await assert.rejects(automount.start(), (error) => {
          assert.ok(error instanceof ProgramFailedError, error);
          assert.match(error.stderr, /not supported on this system/);
          return true;
        });
        assert.deepEqual(await automount.state(), stopped);
        assert.deepEqual(await new Automount(manager, 'mnt-a\\\\x0ab.automount').state(), { ...stopped, where: undefined });
        assert.deepEqual(await new Automount(manager, 'nope.automount').state(), { loadState: 'not-found', activeState: 'inactive' });
      `,
    );
  }),
);

void test('an automount has no verb that systemd refuses for each one', () => {
  const options = { env: {}, clock: globalThis };
  const manager = new Manager(['--system'], options);
  const automount = new Automount(manager, 'a.automount');
  const verbs = ['kill', 'clean', 'reload', 'freeze'];
  assert.deepEqual(
    verbs.filter((verb) => verb in automount),
    [],
  );
});

void test('a limit of an automount does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const automount = new Automount(
    new Manager(['--system'], options),
    'a.automount',
  );
  const refused = [
    // @ts-expect-error "Unknown assignment: MemoryMax=64M"
    () => automount.setProperties({ MemoryMax: '64M' }),
    // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=eth0"
    () => automount.setProperties({ RestrictNetworkInterfaces: ['eth0'] }),
    // @ts-expect-error "Unknown assignment: ManagedOOMSwap=kill"
    () => automount.setProperties({ ManagedOOMSwap: 'kill' }),
  ];
  assert.equal(refused.length, 3);
});
