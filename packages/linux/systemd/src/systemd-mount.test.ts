import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { SystemdMount } from './systemd-mount.ts';
import {
  DEBIAN,
  type Login,
  ROOT,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';

const OPTIONS = { env: {}, clock: globalThis };

/** A container can mount nothing, so each start here ends in "Job failed". `module` gets `mounts`, a SystemdMount of the manager of `scope`, `unit(name)`, the Mount of a name, `failed(call, stderr)`, which gives the ProgramFailedError of a call, and the waits of `WAIT_FOR`. */
const OUTCOMES: {
  outcome: string;
  login: Login;
  scope: '--user' | '--system';
  module: string;
}[] = [
  {
    outcome:
      'mount() makes a unit with each value as it is written, also after a reload, and rejects when the mount fails',
    login: ROOT,
    scope: '--system',
    module: `
      const What = 'tm %n "x';
      const Options = 'size=5%,nosuid,a\\\\,b "c" %h $d';
      await failed(mounts.mount({ What, Where: '/mnt/a b', Type: 'tmpfs', Options }), /Job failed/);
      const mount = unit('mnt-a\\\\x20b.mount');
      const wanted = { What, Where: '/mnt/a b', Type: 'tmpfs', Options, Result: 'exit-code', UnitFileState: 'transient' };
      assert.deepEqual({ ...(await mount.show(Object.keys(wanted))) }, wanted);
      await manager.reload();
      assert.deepEqual({ ...(await mount.show(['What', 'Options'])) }, { What, Options });
    `,
  },
  {
    outcome:
      'a folder whose mount failed rejects until resetFailed(), noBlock resolves when the job is in the queue, and unmount() stops the unit',
    login: ROOT,
    scope: '--system',
    module: `
      const definition = { What: 'tmpfs', Where: '/mnt/t', Type: 'tmpfs' };
      await failed(mounts.mount(definition), /Job failed/);
      await failed(mounts.mount(definition), /already loaded/);
      await unit('mnt-t.mount').resetFailed();
      await mounts.mount(definition, { noBlock: true });
      // systemd-mount refuses to stop a mount whose start is in the queue.
      await waitForState(unit('mnt-t.mount'), { activeState: 'failed' });
      await mounts.unmount('/mnt/t');
    `,
  },
  {
    outcome:
      'an error that is logged whole has no value of an option, unless systemd quoted it in stderr',
    login: ROOT,
    scope: '--system',
    module: `
      const { inspect } = await import('node:util');
      const error = await failed(mounts.mount({ What: 'tmpfs', Where: '/mnt/t', Type: 'tmpfs', Options: 'password=MARKER' }), /Job failed/);
      assert.deepEqual(error.args.slice(-5), ['--type', '--options', '--', 'tmpfs', '/mnt/t']);
      assert.doesNotMatch(inspect(error, { depth: Infinity, showHidden: true }), /MARKER/);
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
          import * as systemd from '@zukhruf/systemd';
          const systemdOptions = { env: process.env, clock: globalThis };
          const mounts = new systemd.SystemdMount(['${scope}'], systemdOptions);
          const manager = new systemd.Manager(['${scope}'], systemdOptions);
          const unit = (name) => new systemd.Mount(manager, name);
          const failed = async (call, stderr) => {
            const [{ reason: error }] = await Promise.allSettled([call]);
            assert.ok(error instanceof systemd.ProgramFailedError, error);
            assert.equal(error.program, 'systemd-mount');
            assert.match(error.stderr, stderr);
            return error;
          };
          ${module}
        `,
    );
  }),
);

void test('a newline in the options, which begins a setting at the next reload, is a RangeError that does not hold the value', async () => {
  const mounts = new SystemdMount(['--system'], OPTIONS);

  const call = mounts.mount({
    What: 'tmpfs',
    Where: '/mnt/t',
    Options: 'secret\nExecSearchPath=/x',
  });

  await assert.rejects(call, (error) => {
    assert.ok(error instanceof RangeError);
    assert.match(error.message, /^Options of \[Mount\]: a newline/);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
});
