import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Busctl } from './busctl.ts';
import {
  DEBIAN,
  type Login,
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
  {
    outcome:
      'scope() moves processes that run into a scope that ends with the last of them',
    login: RUNNER,
    scope: '--user',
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
];

void test.each(OUTCOMES, ({ outcome, login, scope, module }) =>
  test(outcome, async (t) => {
    // Arrange
    await using machine = await startMachine(DEBIAN, t.signal);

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
