import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import { Slice } from './slice.ts';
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
  test(`freeze(), thaw(), kill() and stop() of a slice reach the service in it, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, RUNNER_MANAGER, [
      { name: 'a.slice', text: '[Slice]\nMemoryMax=1G\n' },
      {
        name: 'in.service',
        text: '[Service]\nSlice=a.slice\nExecStart=sleep infinity\n',
      },
    ]);

    // Act and assert
    await runProgram(
      machine,
      RUNNER,
      `
        ${WAIT_FOR}
        import assert from 'node:assert/strict';
        import { Manager, ProgramFailedError, Service, Slice } from '@zukhruf/systemd';
        const manager = new Manager(['--user'], { env: process.env, clock: globalThis });

        const slice = new Slice(manager, 'a.slice');
        const service = new Service(manager, 'in.service');
        const stopped = { loadState: 'loaded', activeState: 'inactive', subState: 'dead', unitFileState: 'static' };
        assert.deepEqual(await slice.state(), stopped);
        await assert.rejects(slice.freeze(), ProgramFailedError);
        await service.start();
        assert.deepEqual(await slice.state(), { ...stopped, activeState: 'active', subState: 'active' });
        await slice.setProperties({ MemoryMax: '64M' }, { runtime: true });
        assert.deepEqual(await slice.show(['MemoryMax']), { MemoryMax: '67108864' });
        await slice.freeze();
        assert.deepEqual(await service.show(['FreezerState']), { FreezerState: 'frozen-by-parent' });
        await slice.thaw();
        assert.deepEqual(await service.show(['FreezerState']), { FreezerState: 'running' });
        await waitFor(() => assert.rejects(slice.kill('SIGCONT', { whom: 'cgroup', subgroup: '/x', wait: true }), (error) => {
          assert.ok(error instanceof ProgramFailedError, error);
          assert.deepEqual(error.args.slice(3), ['kill', '--signal=SIGCONT', '--kill-whom=cgroup', '--kill-subgroup=/x', '--wait', '--', 'a.slice']);
          return true;
        }));
        await slice.kill('SIGKILL');
        const killed = await waitForState(service, { activeState: 'failed' });
        assert.deepEqual(killed.lastExit, { signal: 'SIGKILL' });
        assert.equal((await slice.state()).activeState, 'active');
        await service.start();
        await slice.stop();
        assert.equal((await service.state()).activeState, 'inactive');
        assert.deepEqual(await new Slice(manager, 'nofile.slice').state(), { ...stopped, unitFileState: undefined });
      `,
    );
  }),
);

void test('a slice has no verb that systemd refuses for each one, and an option that it refuses does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const slice = new Slice(new Manager(['--user'], options), 'a.slice');
  assert.deepEqual(
    ['clean', 'reload'].filter((verb) => verb in slice),
    [],
  );
  const refused = [
    // @ts-expect-error "slice units have no main processes"
    () => slice.kill('SIGTERM', { whom: 'main' }),
    // @ts-expect-error "slice units have no control processes"
    () => slice.kill('SIGTERM', { whom: 'control' }),
    // @ts-expect-error "Killing by subgroup is only available for units with control group delegation enabled."
    () => slice.kill('SIGTERM', { whom: 'cgroup', subgroup: '/x' }),
    // @ts-expect-error systemd sends nothing to a slice when there is a value
    () => slice.kill('RTMIN+1', { value: 7 }),
    () =>
      // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=eth0"
      slice.setProperties({ RestrictNetworkInterfaces: ['eth0'] }),
    () =>
      // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=~eth0"
      slice.setProperties({ RestrictNetworkInterfaces: { deny: ['eth0'] } }),
    () =>
      // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces="
      slice.setProperties({ RestrictNetworkInterfaces: { reset: true } }),
  ];
  assert.equal(refused.length, 7);
});
