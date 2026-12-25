import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import type { UnitName } from './names.ts';
import { Scope } from './scope.ts';
import { proveOnMachine } from './testing/handle-rows.ts';
import {
  DISTRIBUTIONS,
  RUNNER,
  RUNNER_MANAGER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';
import { Unit } from './unit.ts';

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`the verbs of a scope reach its processes, and state() says how it is, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);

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
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`isolate() of a scope with AllowIsolate=yes leaves it running and stops a service beside it, on systemd ${distribution.release}`, (t) =>
    proveOnMachine(
      distribution,
      {
        running: RUNNER_MANAGER,
        files: [
          {
            name: 'other.service',
            text: '[Service]\nExecStart=sleep infinity\n',
          },
        ],
        module: `
          import { spawn } from 'node:child_process';
          const other = new systemd.Service(manager, 'other.service');
          await other.start();
          spawn('systemd-run', ['--user', '--scope', '--quiet', '--unit=a.scope', '--property=AllowIsolate=yes', 'sleep', '300'], { stdio: 'ignore' }).unref();
          const scope = new systemd.Unit(manager, 'a.scope');
          await waitForState(scope, { subState: 'running' });
          const before = await scope.show(['ActiveState', 'InvocationID']);
          assert.equal((await other.state()).activeState, 'active');
          await scope.isolate();
          assert.deepEqual(await scope.show(['ActiveState', 'InvocationID']), before);
          assert.equal((await other.state()).activeState, 'inactive');
        `,
      },
      t.signal,
    )),
);

void test('a scope has no verb that systemd refuses for each one, and an option that it refuses does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const scope = new Scope(new Manager(['--user'], options), 'a.scope');
  const verbs = ['start', 'restart', 'isolate', 'reload', 'clean'];
  assert.deepEqual(
    verbs.filter((verb) => verb in scope),
    [],
  );
  const refused = [
    // @ts-expect-error "Isolate is only valid for start."
    () => scope.stop({ jobMode: 'isolate' }),
    // @ts-expect-error "--job-mode=restart-dependencies is only valid for start."
    () => scope.stop({ jobMode: 'restart-dependencies' }),
    // @ts-expect-error "Value parameter only accepted for realtime signals"
    () => scope.kill('SIGTERM', { value: 7 }),
    // @ts-expect-error systemd sends nothing to a scope when there is a value
    () => scope.kill('RTMIN+1', { value: 7 }),
    // @ts-expect-error "scope units have no main processes"
    () => scope.kill('SIGTERM', { whom: 'main' }),
    // @ts-expect-error "scope units have no control processes"
    () => scope.kill('SIGTERM', { whom: 'control' }),
    () =>
      // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=eth0"
      scope.setProperties({ RestrictNetworkInterfaces: ['eth0'] }),
    () =>
      // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=~eth0"
      scope.setProperties({ RestrictNetworkInterfaces: { deny: ['eth0'] } }),
    () =>
      // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces="
      scope.setProperties({ RestrictNetworkInterfaces: { reset: true } }),
  ];
  assert.equal(refused.length, 9);
});

void test('a restart of a Unit whose name is a scope does not compile, and one of a name that can be another unit does', () => {
  const options = { env: {}, clock: globalThis };
  const manager = new Manager(['--user'], options);
  const refused = [
    // @ts-expect-error "Job type restart is not applicable for unit a.scope."
    () => new Unit(manager, 'a.scope').restart(),
    // @ts-expect-error "Job type restart is not applicable for unit a.scope."
    () => new Unit(manager, 'a.scope').reloadOrRestart(),
    (name: UnitName<'scope'>) =>
      // @ts-expect-error The same for each name of a scope.
      new Unit(manager, name).restart(),
  ];
  const taken = [
    (name: UnitName) => new Unit(manager, name).restart(),
    (name: UnitName) => new Unit(manager, name).reloadOrRestart(),
    (name: 'a.scope' | 'a.service') => new Unit(manager, name).restart(),
    () => new Unit(manager, 'a.service').restart(),
    async () => {
      const related = await new Unit(manager, 'a.scope').related('After');
      await Promise.all(
        related.map((name) => new Unit(manager, name).restart()),
      );
    },
    // systemd does nothing for a scope that runs, and `wait` waits for its end.
    () => new Unit(manager, 'a.scope').start({ wait: true }),
    () => new Unit(manager, 'a.scope').tryRestart(),
    () => new Unit(manager, 'a.scope').stop(),
    // systemd isolates a scope that runs and has AllowIsolate=yes.
    () => new Unit(manager, 'a.scope').isolate(),
  ];
  assert.deepEqual([refused.length, taken.length], [3, 9]);
});
