import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Busctl } from './busctl.ts';
import {
  DISTRIBUTIONS,
  type Login,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';

const OPTIONS = { env: {}, clock: globalThis };

/** `module` gets `busctl`, a Busctl of the manager of `scope`, `sleeper()`, which starts a process, `cgroup(pid)`, `scopeOf(name)`, a Scope, and the waits of `WAIT_FOR`. */
const OUTCOMES: {
  outcome: string;
  login: Login;
  scope: '--user' | '--system';
  module: string;
}[] = [
  ...(
    [
      [RUNNER, '--user'],
      [ROOT, '--system'],
    ] as const
  ).map(([login, scope]) => ({
    outcome: `scope() moves processes that run into a scope that ends with the last of them, with ${scope}`,
    login,
    scope,
    module: `
      const [first, second] = [sleeper(), sleeper()];
      const Description = 'a "b" 100% \\\\x $c %n';
      await busctl.scope({ name: 'p.scope', pids: [first.pid, second.pid], Description, Slice: 'app-x.slice' });
      const moved = scopeOf('p.scope');
      assert.equal((await moved.state()).subState, 'running');
      for (const { pid } of [first, second]) assert.match(await cgroup(pid), /\\/app-x\\.slice\\/p\\.scope$/);
      assert.deepEqual({ ...(await moved.show(['Description', 'Slice'])) }, { Description, Slice: 'app-x.slice' });
      await manager.reload();
      assert.equal((await moved.show(['Description'])).Description, Description);
      first.kill();
      await once(first, 'exit');
      assert.equal((await moved.state()).activeState, 'active');
      second.kill();
      await waitForState(moved, { loadState: 'not-found' });
    `,
  })),
  {
    outcome:
      'scope() with a process that is gone moves none, and a name that is in use rejects',
    login: RUNNER,
    scope: '--user',
    module: `
      const [gone, kept] = [sleeper(), sleeper()];
      gone.kill();
      await once(gone, 'exit');
      const before = await cgroup(kept.pid);
      await failed(busctl.scope({ name: 'gone.scope', pids: [kept.pid, gone.pid] }), /No such process/);
      assert.equal(await cgroup(kept.pid), before);
      await busctl.scope({ name: 'used.scope', pids: [kept.pid] });
      await failed(busctl.scope({ name: 'used.scope', pids: [kept.pid] }), /already loaded/);
      kept.kill();
    `,
  },
  {
    outcome: 'scope() waits until its job is over, and a signal ends the wait',
    login: RUNNER,
    scope: '--user',
    module: `
      const units = '/home/runner/.config/systemd/user';
      await mkdir(units, { recursive: true });
      await writeFile(units + '/slow.slice', '[Unit]\\nWants=slow.service\\nAfter=slow.service\\n');
      // It ends when the folder of the flag is there.
      await writeFile(units + '/slow.service', '[Service]\\nType=oneshot\\nExecStart=/bin/sh -c "until test -d /home/runner/go; do sleep 0.1; done"\\n');
      await manager.reload();
      const [first, second] = [sleeper(), sleeper()];
      const before = await cgroup(first.pid);
      const controller = new AbortController();
      const reason = new Error('enough');
      const queued = (name) => waitFor(async () => assert.notEqual((await scopeOf(name).show(['Job'])).Job, '', name + ' has no job'));
      const left = assert.rejects(
        busctl.scope({ name: 'first.scope', pids: [first.pid], Slice: 'slow.slice' }, { signal: controller.signal }),
        (error) => error === reason,
      );
      const moved = busctl.scope({ name: 'second.scope', pids: [second.pid], Slice: 'slow.slice' });
      await queued('first.scope');
      await queued('second.scope');
      controller.abort(reason);
      await waitFor(() => left);
      assert.equal(await cgroup(first.pid), before);
      await mkdir('/home/runner/go');
      await moved;
      assert.match(await cgroup(second.pid), /\\/slow\\.slice\\/second\\.scope$/);
      first.kill();
      second.kill();
    `,
  },
  {
    outcome:
      'scope() rejects with the error of a look that fails before its job is over, such as ManagerUnavailableError when the manager is gone',
    login: RUNNER,
    scope: '--user',
    module: `
      const units = '/home/runner/.config/systemd/user';
      await mkdir(units, { recursive: true });
      await writeFile(units + '/slow.slice', '[Unit]\\nWants=slow.service\\nAfter=slow.service\\n');
      await writeFile(units + '/slow.service', '[Service]\\nType=oneshot\\nExecStart=sleep infinity\\n');
      await manager.reload();
      const { pid } = sleeper();
      const lost = assert.rejects(busctl.scope({ name: 'lost.scope', pids: [pid], Slice: 'slow.slice' }), (error) => {
        assert.ok(error instanceof systemd.ManagerUnavailableError, error);
        assert.equal(error.program, 'systemctl');
        return true;
      });
      await waitFor(async () => assert.notEqual((await scopeOf('lost.scope').show(['Job'])).Job, ''));
      const { MainPID } = await new systemd.Service(new systemd.Manager(['--system'], systemdOptions), 'user@1001.service').show(['MainPID']);
      process.kill(Number(MainPID), 'SIGKILL');
      await waitFor(() => lost);
      process.kill(pid);
    `,
  },
  {
    outcome:
      'scope() resolves when the processes were moved and ended before the read',
    login: RUNNER,
    scope: '--user',
    module: `
      const { pid } = sleeper();
      const bin = '/home/runner/bin';
      await mkdir(bin);
      const script = [
        '#!/bin/sh',
        'until grep -q ends.scope /proc/' + pid + '/cgroup || ! test -d /proc/' + pid + '; do sleep 0.05; done',
        'kill ' + pid,
        'until /usr/bin/systemctl --user show --property=LoadState ends.scope | grep -q not-found; do sleep 0.05; done',
        'exec /usr/bin/systemctl "$@"',
      ];
      await writeFile(bin + '/systemctl', script.join('\\n') + '\\n', { mode: 0o755 });
      const late = new systemd.Busctl(['--user'], { ...systemdOptions, env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
      await late.scope({ name: 'ends.scope', pids: [pid] });
      assert.equal((await scopeOf('ends.scope').state()).loadState, 'not-found');
    `,
  },
  {
    outcome: 'busctl gets the options to ask nobody and to start no pager',
    login: RUNNER,
    scope: '--user',
    module: `
      const bin = '/home/runner/bin';
      await mkdir(bin);
      await writeFile(bin + '/busctl', '#!/bin/sh\\nprintf "%s\\\\n" "$@" > /home/runner/args\\nexec /usr/bin/busctl "$@"\\n', { mode: 0o755 });
      const recorded = new systemd.Busctl(['--user'], { ...systemdOptions, env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
      const { pid } = sleeper();
      await recorded.scope({ name: 'asked.scope', pids: [pid] });
      const args = (await readFile('/home/runner/args', 'utf8')).split('\\n');
      assert.deepEqual(args.slice(0, args.indexOf('call')), ['--user', '--allow-interactive-authorization=no', '--no-pager']);
      process.kill(pid);
    `,
  },
  {
    outcome:
      'scope() with a process of another user rejects, and the scope is failed with the processes that the manager moved',
    login: RUNNER,
    scope: '--user',
    module: `
      const pid = Number(await new systemd.Manager(['--system'], systemdOptions).systemctl(['show', '--property=MainPID', '--value', '--', 'systemd-journald.service']));
      const before = await cgroup(pid);
      const own = sleeper();
      for (const [name, pids] of [['other.scope', [pid]], ['mixed.scope', [own.pid, pid]]]) {
        await assert.rejects(busctl.scope({ name, pids }), { name: 'ProcessesNotMovedError', unit: name });
        const { activeState, result } = await scopeOf(name).state();
        assert.deepEqual({ activeState, result }, { activeState: 'failed', result: 'resources' });
        assert.equal(await cgroup(pid), before);
      }
      assert.match(await cgroup(own.pid), /\\/mixed\\.scope$/);
      own.kill();
    `,
  },
  {
    outcome:
      'what systemd refuses comes back in its own words, and an aborted signal rejects with its reason',
    login: RUNNER,
    scope: '--user',
    module: `
      const { pid } = process;
      await failed(busctl.scope({ name: 'a.scope', pids: [1.5] }), /unsigned 32-bit integer/);
      await failed(busctl.scope({ name: 'a.scope', pids: [-1] }), /unsigned 32-bit integer/);
      await failed(busctl.scope({ name: 'a.scope', pids: [1] }), /is a manager process/);
      await failed(busctl.scope({ name: 'a.scope', pids: [pid], Slice: 'a--b.slice' }), /a--b\\.slice/);
      const reason = new Error('enough');
      await assert.rejects(busctl.scope({ name: 'a.scope', pids: [pid] }, { signal: AbortSignal.abort(reason) }), (error) => error === reason);
      assert.equal((await scopeOf('a.scope').state()).loadState, 'not-found');
    `,
  },
  {
    outcome: 'a user that the system manager refuses: PermissionDeniedError',
    login: RUNNER,
    scope: '--system',
    module: `
      await assert.rejects(busctl.scope({ name: 'a.scope', pids: [process.pid] }), { name: 'PermissionDeniedError' });
    `,
  },
  {
    outcome:
      'no user bus: ManagerUnavailableError, and no busctl on the PATH: SystemdUnavailableError',
    login: { User: 'runner', Env: [] },
    scope: '--user',
    module: `
      const definition = { name: 'a.scope', pids: [process.pid] };
      await assert.rejects(busctl.scope(definition), { name: 'ManagerUnavailableError' });
      process.env.PATH = '/nowhere';
      await assert.rejects(busctl.scope(definition), { name: 'SystemdUnavailableError' });
    `,
  },
];

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    OUTCOMES.map((row) => ({ ...row, distribution })),
  ),
  ({ outcome, login, scope, module, distribution }) =>
    test(`${outcome}, on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);

      // Act and assert
      await runProgram(
        machine,
        login,
        `
          ${WAIT_FOR}
          import assert from 'node:assert/strict';
          import { spawn } from 'node:child_process';
          import { once } from 'node:events';
          import { mkdir, readFile, writeFile } from 'node:fs/promises';
          import * as systemd from '@zukhruf/systemd';
          const systemdOptions = { env: process.env, clock: globalThis };
          const busctl = new systemd.Busctl(['${scope}'], systemdOptions);
          const manager = new systemd.Manager(['${scope}'], systemdOptions);
          const scopeOf = (name) => new systemd.Scope(manager, name);
          const sleeper = () => spawn('sleep', ['600'], { stdio: 'ignore' });
          const cgroup = async (pid) => (await readFile('/proc/' + pid + '/cgroup', 'utf8')).trimEnd();
          const failed = async (call, stderr) => {
            const [{ reason: error }] = await Promise.allSettled([call]);
            assert.ok(error instanceof systemd.ProgramFailedError, error);
            assert.equal(error.program, 'busctl');
            assert.match(error.stderr, stderr);
          };
          ${module}
        `,
      );
    }),
);

const REFUSED: {
  what: string;
  definition: Partial<Parameters<Busctl['scope']>[0]>;
  message: RegExp;
}[] = [
  {
    what: 'a PID of 0, which is busctl itself',
    definition: { pids: [7, 0] },
    message: /^pids has a 0/,
  },
  {
    what: 'a newline in the description, which begins a setting on systemd 259',
    definition: { Description: 'secret\nSlice=x.slice' },
    message: /^Description of \[Unit\]: (?!.*secret)/,
  },
  {
    what: 'an empty description, which systemd ignores',
    definition: { Description: '' },
    message: /^Description of \[Unit\]: /,
  },
  {
    what: 'the name of no scope',
    definition: { name: 'a b.scope' },
    message: /is not the name of a unit/,
  },
  {
    what: 'the name of no slice',
    definition: { Slice: 'a b.slice' },
    message: /is not the name of a unit/,
  },
];

void test.each(REFUSED, ({ what, definition, message }) =>
  test(`${what} is a RangeError`, async () => {
    const busctl = new Busctl(['--user'], OPTIONS);

    const call = busctl.scope({ name: 'a.scope', pids: [7], ...definition });

    await assert.rejects(call, { name: 'RangeError', message });
  }),
);

void test('what makes no scope does not compile', () => {
  const busctl = new Busctl(['--user'], OPTIONS);

  const compiles = () => [
    new Busctl(['--system', '--host=root@a'], OPTIONS),
    new Busctl(['--user', '--machine=a@.host'], OPTIONS),
    new Busctl(['--capsule=a'], OPTIONS),
    // @ts-expect-error "Cannot access user instance remotely."
    new Busctl(['--user', '--host=a'], OPTIONS),
    // @ts-expect-error A scope with no process is an "Invalid argument".
    busctl.scope({ name: 'a.scope', pids: [] }),
    // @ts-expect-error Only a scope takes processes that run.
    busctl.scope({ name: 'a.service', pids: [7] }),
    // @ts-expect-error A scope is in a slice.
    busctl.scope({ name: 'a.scope', pids: [7], Slice: 'a.service' }),
    // @ts-expect-error A limit goes through `Scope.setProperties()`.
    busctl.scope({ name: 'a.scope', pids: [7], MemoryMax: '1G' }),
  ];

  assert.equal(typeof compiles, 'function');
});
