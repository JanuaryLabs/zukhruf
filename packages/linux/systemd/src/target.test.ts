import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import { Target } from './target.ts';
import {
  DISTRIBUTIONS,
  RUNNER,
  RUNNER_MANAGER,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './testing/machine.ts';

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`start() and stop() of a target change its state(), on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, RUNNER_MANAGER, [
      { name: 'a.target', text: '[Unit]\nDescription=a\n' },
    ]);

    // Act and assert
    await runProgram(
      machine,
      RUNNER,
      `
        import assert from 'node:assert/strict';
        import { Manager, Target } from '@zukhruf/systemd';
        const manager = new Manager(['--user'], { env: process.env, clock: globalThis });

        const target = new Target(manager, 'a.target');
        const stopped = { loadState: 'loaded', activeState: 'inactive', subState: 'dead', unitFileState: 'static' };
        assert.deepEqual(await target.state(), stopped);
        await target.start();
        assert.deepEqual(await target.state(), { ...stopped, activeState: 'active', subState: 'active' });
        await target.stop();
        assert.deepEqual(await target.state(), stopped);
        assert.deepEqual(await new Target(manager, 'nope.target').state(), { loadState: 'not-found', activeState: 'inactive' });
      `,
    );
  }),
);

void test('a target has no verb that systemd refuses for each one', () => {
  const options = { env: {}, clock: globalThis };
  const target = new Target(new Manager(['--user'], options), 'a.target');
  const verbs = ['kill', 'clean', 'reload', 'freeze'];
  assert.deepEqual(
    verbs.filter((verb) => verb in target),
    [],
  );
});

void test('a limit of a target does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const target = new Target(new Manager(['--system'], options), 'a.target');
  const refused = [
    // @ts-expect-error "Unknown assignment: MemoryMax=64M"
    () => target.setProperties({ MemoryMax: '64M' }),
    // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=eth0"
    () => target.setProperties({ RestrictNetworkInterfaces: ['eth0'] }),
    // @ts-expect-error "Unknown assignment: ManagedOOMSwap=kill"
    () => target.setProperties({ ManagedOOMSwap: 'kill' }),
  ];
  assert.equal(refused.length, 3);
});
