import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import { Socket } from './socket.ts';
import { proveOnMachine } from './testing/handle-rows.ts';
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
  test(`state() of a socket gives each address, the connections and why a start failed, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, RUNNER_MANAGER, [
      {
        name: 'odd.socket',
        text: '[Socket]\nListenStream=/tmp/ü (x)\nListenDatagram=127.0.0.1:7001\nListenFIFO=/tmp/ü fifo\nService=idle.service\n',
      },
      { name: 'idle.service', text: '[Service]\nExecStart=sleep infinity\n' },
      {
        name: 'each.socket',
        text: '[Socket]\nListenStream=127.0.0.1:7002\nAccept=yes\nMaxConnections=1\n',
      },
      {
        name: 'each@.service',
        text: '[Service]\nExecStart=cat\nStandardInput=socket\n',
      },
      { name: 'late.socket', text: '[Socket]\nListenStream=127.0.0.1:7002\n' },
      { name: 'late.service', text: '[Service]\nExecStart=sleep infinity\n' },
    ]);

    // Act and assert
    await runProgram(
      machine,
      RUNNER,
      `
        ${WAIT_FOR}
        import assert from 'node:assert/strict';
        import { once } from 'node:events';
        import { connect } from 'node:net';
        import { Manager, ProgramFailedError, Service, Socket } from '@zukhruf/systemd';
        const manager = new Manager(['--user'], { env: process.env, clock: globalThis });

        const odd = new Socket(manager, 'odd.socket');
        const stopped = {
          loadState: 'loaded', activeState: 'inactive', subState: 'dead', unitFileState: 'static', result: 'success',
          listen: [
            { type: 'Stream', address: '/tmp/\\\\303\\\\274 (x)' },
            { type: 'Datagram', address: '127.0.0.1:7001' },
            { type: 'FIFO', address: '/tmp/ü fifo' },
          ],
          connections: { open: 0, accepted: 0, refused: 0 },
        };
        assert.deepEqual(await odd.state(), stopped);
        await odd.start();
        await new Service(manager, 'idle.service').start();
        assert.deepEqual(await odd.state(), { ...stopped, activeState: 'active', subState: 'running' });

        const each = new Socket(manager, 'each.socket');
        await each.start();
        const { subState, activeState } = await each.state();
        assert.deepEqual({ subState, activeState }, { subState: 'listening', activeState: 'active' });
        const first = connect(7002, '127.0.0.1');
        await once(first, 'connect');
        const until = async (expected) => (await waitForState(each, { connections: expected })).connections;
        await until({ open: 1 });
        const above = [connect(7002, '127.0.0.1'), connect(7002, '127.0.0.1')];
        for (const socket of above) socket.on('error', () => {});
        assert.deepEqual(await until({ refused: 2 }), { open: 1, accepted: 1, refused: 2 });
        first.destroy();
        assert.deepEqual(await until({ open: 0 }), { open: 0, accepted: 1, refused: 2 });

        const late = new Socket(manager, 'late.socket');
        await assert.rejects(late.start(), ProgramFailedError);
        const failed = await late.state();
        assert.equal(failed.activeState, 'failed');
        assert.equal(failed.subState, 'failed');
        assert.equal(failed.result, 'resources');

        assert.deepEqual(await new Socket(manager, 'nope.socket').state(), { loadState: 'not-found', activeState: 'inactive' });
        for (const socket of above) socket.destroy();
      `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`kill(), clean() and setProperties() of a socket reach its control process, its folder and its limit, on systemd ${distribution.release}`, (t) =>
    proveOnMachine(
      distribution,
      {
        running: RUNNER_MANAGER,
        files: [
          {
            name: 'slow.socket',
            text: '[Socket]\nListenStream=127.0.0.1:7003\nExecStartPre=sleep infinity\nService=idle.service\n',
          },
          {
            name: 'kept.socket',
            text: '[Socket]\nListenStream=127.0.0.1:7004\nExecStartPre=true\nStateDirectory=kept\nService=idle.service\n',
          },
          {
            name: 'idle.service',
            text: '[Service]\nExecStart=sleep infinity\n',
          },
        ],
        module: `
          import { access } from 'node:fs/promises';
          const slow = new systemd.Socket(manager, 'slow.socket');
          await slow.start({ noBlock: true });
          await waitForState(slow, { subState: 'start-pre' });
          await slow.kill('SIGUSR1', { whom: 'control', wait: true });
          const { activeState, result } = await slow.state();
          assert.deepEqual({ activeState, result }, { activeState: 'failed', result: 'signal' });

          const folder = '/home/runner/.local/state/kept';
          const kept = new systemd.Socket(manager, 'kept.socket');
          await kept.start();
          await kept.setProperties({ MemoryMax: '64M' }, { runtime: true });
          assert.deepEqual(await kept.show(['MemoryMax']), { MemoryMax: '67108864' });
          await assert.rejects(kept.clean(['state']), { stderr: /Unit is not inactive/ });
          await kept.stop();
          await access(folder);
          await assert.rejects(kept.clean(['cache']), { stderr: /No matching resources found/ });
          await kept.clean(['state']);
          await assert.rejects(access(folder), { code: 'ENOENT' });
        `,
      },
      t.signal,
    )),
);

void test('a socket has no verb that systemd refuses for each one, and takes no property and no name of another type', () => {
  const options = { env: {}, clock: globalThis };
  const socket = new Socket(new Manager(['--user'], options), 'a.socket');
  assert.deepEqual(
    ['reload', 'freeze'].filter((verb) => verb in socket),
    [],
  );
  const refused = [
    // @ts-expect-error a property of a mount
    () => socket.show(['What']),
    // @ts-expect-error the name of another type
    () => new Socket(socket.manager, 'a.service'),
    // @ts-expect-error "socket units have no main processes"
    () => socket.kill('SIGTERM', { whom: 'main' }),
    // @ts-expect-error "Killing by subgroup is only available for units with control group delegation enabled."
    () => socket.kill('SIGTERM', { whom: 'cgroup', subgroup: '/x' }),
  ];
  assert.equal(refused.length, 4);
});
