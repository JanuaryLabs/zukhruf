import { test } from '@zukhruf/parameterized-test';

import {
  DEBIAN,
  RUNNER,
  RUNNER_MANAGER,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';

void test('state() of a socket gives each address, the connections and why a start failed', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);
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
});
