import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import { PathUnit } from './path.ts';
import {
  DISTRIBUTIONS,
  RUNNER,
  RUNNER_MANAGER,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`state() of a path says whether it waits, its unit runs, or a limit stopped it, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, RUNNER_MANAGER, [
      {
        name: 'go.path',
        text: '[Path]\nPathExists=/tmp/go\nUnit=runs.service\n',
      },
      { name: 'runs.service', text: '[Service]\nExecStart=sleep infinity\n' },
      {
        name: 'loop.path',
        text: '[Path]\nPathExists=/tmp\nUnit=once.service\nTriggerLimitIntervalSec=1h\nTriggerLimitBurst=3\n',
      },
      {
        name: 'once.service',
        text: '[Unit]\nStartLimitBurst=1000\n[Service]\nType=oneshot\nExecStart=true\n',
      },
    ]);

    // Act and assert
    await runProgram(
      machine,
      RUNNER,
      `
        ${WAIT_FOR}
        import assert from 'node:assert/strict';
        import { rm, writeFile } from 'node:fs/promises';
        import { Manager, PathUnit, Service } from '@zukhruf/systemd';
        const manager = new Manager(['--user'], { env: process.env, clock: globalThis });

        const path = new PathUnit(manager, 'go.path');
        const stopped = { loadState: 'loaded', activeState: 'inactive', subState: 'dead', unitFileState: 'static', result: 'success' };
        assert.deepEqual(await path.state(), stopped);
        await path.start();
        assert.deepEqual(await path.state(), { ...stopped, activeState: 'active', subState: 'waiting' });
        await writeFile('/tmp/go', '');
        assert.equal((await waitForState(path, { subState: 'running' })).activeState, 'active');
        await rm('/tmp/go');
        await new Service(manager, 'runs.service').stop();
        await waitForState(path, { subState: 'waiting' });

        const loop = new PathUnit(manager, 'loop.path');
        await loop.start();
        assert.deepEqual(await waitForState(loop, { subState: 'failed' }), { ...stopped, activeState: 'failed', subState: 'failed', result: 'trigger-limit-hit' });
        assert.deepEqual(await new PathUnit(manager, 'nope.path').state(), { loadState: 'not-found', activeState: 'inactive' });
      `,
    );
  }),
);

void test('a path has no verb that systemd refuses for each one', () => {
  const options = { env: {}, clock: globalThis };
  const path = new PathUnit(new Manager(['--user'], options), 'a.path');
  const verbs = ['kill', 'clean', 'reload', 'freeze'];
  assert.deepEqual(
    verbs.filter((verb) => verb in path),
    [],
  );
});

void test('a limit of a path does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const path = new PathUnit(new Manager(['--system'], options), 'a.path');
  const refused = [
    // @ts-expect-error "Unknown assignment: MemoryMax=64M"
    () => path.setProperties({ MemoryMax: '64M' }),
    // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=eth0"
    () => path.setProperties({ RestrictNetworkInterfaces: ['eth0'] }),
    // @ts-expect-error "Unknown assignment: ManagedOOMSwap=kill"
    () => path.setProperties({ ManagedOOMSwap: 'kill' }),
  ];
  assert.equal(refused.length, 3);
});
