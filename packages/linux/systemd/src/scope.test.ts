import { test } from '@zukhruf/parameterized-test';

import { DEBIAN, RUNNER, runProgram, startMachine } from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';

void test('the verbs of a scope reach its processes, and state() says how it is', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);

  // Act and assert
  await runProgram(
    machine,
    RUNNER,
    `
        ${WAIT_FOR}
        import assert from 'node:assert/strict';
        import { spawn } from 'node:child_process';
        import { once } from 'node:events';
        import { inspect } from 'node:util';
        import { Manager, ProgramFailedError, Scope, Unit, UnitNotFoundError } from '@zukhruf/systemd';
        const manager = new Manager(['--user'], { env: process.env, clock: globalThis });
        const start = async (name, ...flags) => {
          const child = spawn('systemd-run', ['--user', '--scope', '--quiet', '--unit=' + name, ...flags, 'sleep', '300'], { stdio: 'ignore' });
          const scope = new Scope(manager, name);
          await waitFor(async () => {
            assert.equal(child.exitCode, null);
            assert.equal((await scope.state()).subState, 'running');
          });
          return { scope, ended: once(child, 'exit') };
        };
        const running = { loadState: 'loaded', activeState: 'active', subState: 'running', unitFileState: 'transient', result: 'success' };
        const gone = { loadState: 'not-found', activeState: 'inactive' };

        const a = await start('a.scope');
        assert.deepEqual(await a.scope.state(), running);
        const unit = new Unit(manager, 'a.scope');
        for (const verb of ['restart', 'reloadOrRestart'])
          await assert.rejects(unit[verb](), { name: 'ProgramFailedError', stderr: /Job type restart is not applicable for unit a.scope/ });
        await a.scope.freeze();
        assert.deepEqual(await a.scope.show(['FreezerState']), { FreezerState: 'frozen' });
        await a.scope.thaw();
        assert.deepEqual(await a.scope.show(['FreezerState']), { FreezerState: 'running' });
        await a.scope.setProperties({ MemoryMax: '64M' }, { runtime: true });
        assert.deepEqual(await a.scope.show(['MemoryMax']), { MemoryMax: '67108864' });
        await a.scope.kill('SIGCONT', { whom: 'cgroup' });
        const args = async (call) => {
          const error = await call.then(() => assert.fail('resolved'), (reason) => reason);
          assert.ok(error instanceof ProgramFailedError, inspect(error) + ', and the scope is ' + inspect(await a.scope.state()));
          return error.args.slice(3);
        };
        assert.deepEqual(await waitFor(() => args(a.scope.kill('SIGCONT', { whom: 'cgroup', subgroup: '/x', wait: true }))), ['kill', '--signal=SIGCONT', '--kill-whom=cgroup', '--kill-subgroup=/x', '--wait', '--', 'a.scope']);
        assert.deepEqual(await args(a.scope.stop({ jobMode: 'lenient', noBlock: true })), ['stop', '--job-mode=lenient', '--no-block', '--', 'a.scope']);
        assert.deepEqual(await a.scope.state(), running);
        await a.scope.stop();
        await a.ended;
        assert.deepEqual(await a.scope.state(), gone);
        await assert.rejects(a.scope.stop(), UnitNotFoundError);

        const b = await start('b.scope');
        await b.scope.kill('SIGKILL', { wait: true });
        assert.deepEqual(await b.scope.state(), gone);

        const c = await start('c.scope', '--property=RuntimeMaxSec=3');
        await c.scope.kill('SIGCONT', { wait: true });
        assert.deepEqual(await c.scope.state(), { ...running, activeState: 'failed', subState: 'failed', result: 'timeout' });
        await c.scope.resetFailed();
        assert.deepEqual(await c.scope.state(), gone);
      `,
  );
});
