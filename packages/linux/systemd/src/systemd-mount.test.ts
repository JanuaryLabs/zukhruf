import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { SystemdMount } from './systemd-mount.ts';
import {
  DISTRIBUTIONS,
  type Login,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';
import { specified } from './values.ts';

const OPTIONS = { env: {}, clock: globalThis };

type MountDefinition = Parameters<SystemdMount['mount']>[0];
/** A value for each key that `mount()` takes: without one of them the table does not compile. Each differs from what the test gives the other calls. */
const MOUNT_VALUES = {
  What: 'words',
  Where: '/mnt/where',
  Type: 'ramfs',
  Options: 'size=1M',
} as const satisfies Required<Omit<MountDefinition, 'automount'>>;
/** The same for the keys of its automount, with the option of systemd-mount for each. */
const AUTOMOUNT_VALUES = {
  idle: { value: 5, option: '--timeout-idle-sec' },
} as const satisfies {
  [K in keyof Required<MountDefinition>['automount']]-?: {
    value: Required<MountDefinition>['automount'][K];
    option: `--${string}`;
  };
};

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
      'systemd-mount takes each key that the type of a mount has, and the unit has its value',
    login: ROOT,
    scope: '--system',
    module: `
      for (const [index, [key, value]] of Object.entries(${JSON.stringify(MOUNT_VALUES)}).entries()) {
        const definition = { What: 'tmpfs', Where: '/mnt/key' + index, Type: 'tmpfs', [key]: value };
        await failed(mounts.mount(definition), /Job failed/);
        const shown = await unit(systemd.pathUnitName(definition.Where, 'mount')).show([key]);
        assert.deepEqual({ ...shown }, { [key]: value });
      }
    `,
  },
  {
    outcome:
      'systemd-mount takes each key that the type of an automount has, before it says that a container does not support one',
    login: ROOT,
    scope: '--system',
    module: `
      for (const [key, { value, option }] of Object.entries(${JSON.stringify(AUTOMOUNT_VALUES)})) {
        const error = await failed(mounts.mount({ What: 'tmpfs', Where: '/mnt/u', Type: 'tmpfs', automount: { [key]: value } }), /mnt-u\\.automount not supported/);
        assert.ok(error.args.includes(option), error.args.join(' '));
      }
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
      'the folder at the end of a symlink gives the name, and a folder that is not there is made',
    login: ROOT,
    scope: '--system',
    module: `
      await mkdir('/mnt/real');
      await symlink('/mnt/real', '/mnt/link');
      await failed(mounts.mount({ What: 'tmpfs', Where: '/mnt/link', Type: 'tmpfs' }), /Job failed/);
      assert.equal((await unit('mnt-real.mount').state()).loadState, 'loaded');
      assert.equal((await unit('mnt-link.mount').state()).loadState, 'not-found');
    `,
  },
  {
    outcome:
      'automount asks for an automount with its idle time, which a container does not support',
    login: ROOT,
    scope: '--system',
    module: `
      // It prints what it gets, because the args of the error have no value.
      await mkdir('/tmp/bin');
      await writeFile('/tmp/bin/systemd-mount', '#!/bin/sh\\nprintf "%s\\\\n" "$@"\\nexec /usr/bin/systemd-mount "$@"\\n', { mode: 0o755 });
      const printing = new systemd.SystemdMount(['--system'], { ...systemdOptions, env: { ...process.env, PATH: '/tmp/bin:' + process.env.PATH } });
      for (const [idle, text] of [[2, '2s'], ['5min', '5min'], ['infinity', 'infinity']]) {
        const { stdout } = await failed(printing.mount({ What: 'tmpfs', Where: '/mnt/u', Type: 'tmpfs', automount: { idle } }), /mnt-u\\.automount not supported/);
        assert.deepEqual(stdout.trimEnd().split('\\n'), ['--system', '--no-ask-password', '--no-pager', '--type=tmpfs', '--automount=yes', '--timeout-idle-sec=' + text, '--', 'tmpfs', '/mnt/u']);
      }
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
  {
    outcome: 'what systemd-mount refuses comes back in its own words',
    login: ROOT,
    scope: '--system',
    module: `
      await failed(mounts.mount({ What: 'tmpfs', Where: '/', Type: 'tmpfs' }), /Refusing to operate on root directory/);
      await failed(mounts.mount({ What: '/dev/nope', Where: '/mnt/t' }), /No such file or directory/);
      for (const idle of [Number.NaN, -1, 'NaNs'])
        await failed(mounts.mount({ What: 'tmpfs', Where: '/mnt/t', Type: 'tmpfs', automount: { idle } }), /Failed to parse timeout: /);
      await failed(mounts.unmount('/mnt/absent'), /No such file or directory/);
      await failed(mounts.unmount('/'), /Refusing to unmount root directory/);
    `,
  },
  {
    outcome:
      'an option that systemd-mount quotes is in stderr, and not in the message or the stack',
    login: ROOT,
    scope: '--system',
    module: `
      const error = await failed(mounts.mount({ What: 'tmpfs', Where: '/mnt/t', Type: 'tmpfs', Options: 'x-systemd.device-bound=hunter2' }), /hunter2/);
      assert.equal(error.message, 'systemd-mount exited with code 1. Its words are in stderr, and they can quote the values');
      assert.doesNotMatch(error.stack, /hunter2/);
    `,
  },
  {
    outcome:
      'a signal that ends systemd-mount: an ExitError that has nothing of the stderr, which can quote a value',
    login: ROOT,
    scope: '--system',
    module: `
      const { inspect } = await import('node:util');
      await mkdir('/tmp/bin');
      await writeFile('/tmp/bin/systemd-mount', '#!/bin/sh\\necho hunter2 >&2\\nkill -KILL $$\\n', { mode: 0o755 });
      const killed = new systemd.SystemdMount(['--system'], { ...systemdOptions, env: { ...process.env, PATH: '/tmp/bin:' + process.env.PATH } });
      for (const call of [() => killed.mount({ What: 'tmpfs', Where: '/mnt/t', Type: 'tmpfs' }), () => killed.unmount('/mnt/t')])
        await assert.rejects(call(), (error) => {
          assert.ok(error instanceof ExitError, error);
          assert.deepEqual(error.end, { signal: 'SIGKILL' });
          assert.doesNotMatch(inspect(error, { depth: Infinity, showHidden: true }), /hunter2/);
          return true;
        });
    `,
  },
  {
    outcome: 'a signal that aborted rejects with its reason and makes no unit',
    login: ROOT,
    scope: '--system',
    module: `
      const reason = new Error('enough');
      const options = { signal: AbortSignal.abort(reason) };
      await assert.rejects(mounts.mount({ What: 'tmpfs', Where: '/mnt/t', Type: 'tmpfs' }, options), (error) => error === reason);
      await assert.rejects(mounts.unmount('/mnt', options), (error) => error === reason);
      assert.equal((await unit('mnt-t.mount').state()).loadState, 'not-found');
    `,
  },
  {
    outcome: 'a user that the system manager refuses: PermissionDeniedError',
    login: RUNNER,
    scope: '--system',
    module: `
      await assert.rejects(mounts.mount({ What: 'tmpfs', Where: '/mnt/t', Type: 'tmpfs' }), { name: 'PermissionDeniedError' });
    `,
  },
  {
    outcome:
      'no user bus: ManagerUnavailableError, and no systemd-mount on the PATH: SystemdUnavailableError',
    login: { User: 'runner', Env: [] },
    scope: '--user',
    module: `
      const calls = [() => mounts.mount({ What: 'tmpfs', Where: '/mnt/t', Type: 'tmpfs' }), () => mounts.unmount('/mnt')];
      for (const call of calls) await assert.rejects(call(), { name: 'ManagerUnavailableError' });
      process.env.PATH = '/nowhere';
      for (const call of calls) await assert.rejects(call(), { name: 'SystemdUnavailableError' });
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
          import { mkdir, symlink, writeFile } from 'node:fs/promises';
          import { ExitError } from '@zukhruf/process';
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

const LOST: {
  what: string;
  mount: Partial<Parameters<SystemdMount['mount']>[0]>;
  message: RegExp;
}[] = [
  {
    what: 'an option that only /etc/fstab has',
    mount: { Options: 'secret,noauto' },
    message: /^Options of \[Mount\]: noauto works only in \/etc\/fstab/,
  },
  {
    what: 'a newline in the options, which begins a setting at the next reload',
    mount: { Options: 'secret\nExecSearchPath=/x' },
    message: /^Options of \[Mount\]: a newline/,
  },
  {
    what: 'a space at the end of the source, which a reload cuts off',
    mount: { What: 'secret ' },
    message: /^What of \[Mount\]: systemd cuts off/,
  },
  {
    what: 'a newline in the type',
    mount: { Type: 'secret\nOptions=x' },
    message: /^Type of \[Mount\]: a newline/,
  },
  {
    what: 'a NUL in the folder',
    mount: { Where: '/secret\0' },
    message: /^Where has a NUL/,
  },
];

void test.each(LOST, ({ what, mount, message }) =>
  test(`${what} is a RangeError that does not hold the value`, async () => {
    const mounts = new SystemdMount(['--system'], OPTIONS);

    const call = mounts.mount({ What: 'tmpfs', Where: '/mnt/t', ...mount });

    await assert.rejects(call, (error) => {
      assert.ok(error instanceof RangeError);
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }),
);

void test('unmount() of a folder with a NUL is a RangeError that does not hold it', async () => {
  const mounts = new SystemdMount(['--system'], OPTIONS);

  const call = mounts.unmount('/secret\0');

  await assert.rejects(call, {
    name: 'RangeError',
    message: /^where has a NUL(?!.*secret)/,
  });
});

void test('what systemd-mount refuses does not compile', () => {
  const mounts = new SystemdMount(['--user'], OPTIONS);
  const mount = { What: 'tmpfs', Where: '/mnt/t' } as const;

  const compiles = () => [
    new SystemdMount(['--system'], OPTIONS),
    new SystemdMount(['--system', '--host=root@a'], OPTIONS),
    new SystemdMount(['--system', '--machine=a'], OPTIONS),
    // @ts-expect-error "Execution in user context is not supported on non-local systems."
    new SystemdMount(['--user', '--machine=a@.host'], OPTIONS),
    // @ts-expect-error systemd-mount has no `--capsule`.
    new SystemdMount(['--capsule=a'], OPTIONS),
    mounts.mount({ ...mount, automount: { idle: '5min' } }),
    // @ts-expect-error An automount says when it unmounts, or `infinity`.
    mounts.mount({ ...mount, automount: {} }),
    // @ts-expect-error The name of a unit comes from an absolute path.
    mounts.mount({ ...mount, Where: 'mnt/t' }),
    // @ts-expect-error With no source, systemd-mount looks for a device.
    mounts.mount({ Where: '/mnt/t' }),
    // @ts-expect-error systemd expands no specifier in a property.
    mounts.mount({ ...mount, What: specified`%t/x` }),
    // @ts-expect-error A relative path is no folder of the manager.
    mounts.unmount('mnt/t'),
    mounts.mount(mount, { noBlock: true }),
    mounts.unmount('/mnt/t', { noBlock: true }),
    // @ts-expect-error systemd-mount has no `--job-mode`.
    mounts.mount(mount, { jobMode: 'fail' }),
    // @ts-expect-error systemd-mount has no `--job-mode`.
    mounts.unmount('/mnt/t', { jobMode: 'fail' }),
  ];

  assert.equal(typeof compiles, 'function');
});
