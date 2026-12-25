import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import type { UnitName } from './names.ts';
import type { Loaded } from './states.ts';
import { Swap } from './swap.ts';
import { proveOnMachine } from './testing/handle-rows.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import type { ProcessUnit } from './unit.ts';

// systemd starts no swap in a container.
void test.each(DISTRIBUTIONS, (distribution) =>
  test(`state() of a swap gives the path of its file or its device, also after a start that systemd refused, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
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
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`setProperties() changes the description of a swap that is not active, and clean() rejects when there is nothing to remove, on systemd ${distribution.release}`, (t) =>
    proveOnMachine(
      distribution,
      {
        running: SYSTEM_MANAGER,
        files: [{ name: 'var-a.swap', text: '[Swap]\nWhat=/var/a\n' }],
        module: `
          const swap = new systemd.Swap(manager, 'var-a.swap');
          await swap.setProperties({ Description: 'More room' }, { runtime: true });
          assert.deepEqual(await swap.show(['ActiveState', 'Description']), { ActiveState: 'inactive', Description: 'More room' });
          await assert.rejects(swap.clean(['state']), { name: 'ProgramFailedError', stderr: /No matching resources found/ });
        `,
      },
      t.signal,
    )),
);

void test('a swap has no verb that systemd refuses for each one, and a property that it refuses does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const swap = new Swap(new Manager(['--system'], options), 'a.swap');
  assert.deepEqual(
    ['reload', 'freeze'].filter((verb) => verb in swap),
    [],
  );
  const refused = [
    // @ts-expect-error "Unknown assignment: MemoryMax=64M"
    () => swap.setProperties({ MemoryMax: '64M' }),
    // @ts-expect-error "Unknown assignment: MemoryMax="
    () => swap.setProperties({ MemoryMax: { reset: true } }),
    // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=eth0"
    () => swap.setProperties({ RestrictNetworkInterfaces: ['eth0'] }),
    // @ts-expect-error "Unknown assignment: IPAccounting=yes"
    () => swap.setProperties({ IPAccounting: true }),
    // @ts-expect-error "Unknown assignment: ManagedOOMSwap=kill"
    () => swap.setProperties({ ManagedOOMSwap: 'kill' }),
  ];
  assert.equal(refused.length, 5);
});

void test('a unit that can be a swap takes a description and markers, and a limit of it does not compile', () => {
  type AnyProcessUnit = ProcessUnit<UnitName, Loaded, string>;
  const taken = [
    (unit: AnyProcessUnit) => unit.setProperties({ Description: 'words' }),
    (unit: AnyProcessUnit) =>
      unit.setProperties({ Markers: ['+needs-restart'] }, { runtime: true }),
  ];
  const refused = [
    // @ts-expect-error For a swap: "Unknown assignment: MemoryMax=64M"
    (unit: AnyProcessUnit) => unit.setProperties({ MemoryMax: '64M' }),
    (unit: AnyProcessUnit) =>
      // @ts-expect-error For a swap: "Unknown assignment: RestrictNetworkInterfaces=eth0"
      unit.setProperties({ RestrictNetworkInterfaces: ['eth0'] }),
    // @ts-expect-error For a swap: "Unknown assignment: ManagedOOMSwap=kill"
    (unit: AnyProcessUnit) => unit.setProperties({ ManagedOOMSwap: 'kill' }),
  ];
  assert.deepEqual([taken.length, refused.length], [2, 3]);
});
