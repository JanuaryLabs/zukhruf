import assert from 'node:assert/strict';
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { poll, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { ManagerUnavailableError } from './errors.ts';
import { Jobs } from './jobs.ts';
import { ManagerEnvironment } from './manager-environment.ts';
import { ManagerSettings } from './manager-settings.ts';
import { Manager, type OwnConnection } from './manager.ts';
import type { CancelOptions } from './program.ts';
import { SystemdRun } from './systemd-run.ts';
import {
  DEBIAN,
  DISTRIBUTIONS,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a program that asks its user manager for the Version gets the one that systemctl --version of the same machine prints, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);

    // Act
    const stdout = await runProgram(
      machine,
      RUNNER,
      `
        import { Manager } from '@zukhruf/systemd';
        const manager = new Manager(['--user'], { env: process.env, clock: globalThis });
        console.log(JSON.stringify(await manager.show(['Version'])));
      `,
    );

    // Assert
    const systemctl = await machine.exec({ Cmd: ['systemctl', '--version'] });
    const printed = /^systemd (\d+) \((.+)\)$/m.exec(systemctl.stdout);
    assert.equal(printed?.[1], String(distribution.release), systemctl.output);
    assert.deepEqual(JSON.parse(stdout), { Version: printed[2] });
  }),
);

void test('a program that asks its user manager for the Version with no XDG_RUNTIME_DIR gets a ManagerUnavailableError, because systemctl cannot reach that manager', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);

  // Act and assert
  await runProgram(
    machine,
    { User: 'runner', Env: [] },
    `
      import assert from 'node:assert/strict';
      import { Manager, ManagerUnavailableError } from '@zukhruf/systemd';
      const manager = new Manager(['--user'], { env: process.env, clock: globalThis });
      await assert.rejects(manager.show(['Version']), (error) => {
        assert.ok(error instanceof ManagerUnavailableError, error);
        assert.match(error.stderr, /^Failed to connect to /);
        return true;
      });
    `,
  );
});

void test('show() gives each line of a value, up to the next property that it asked for', async () => {
  // Arrange: a stand-in, because systemctl 263 and 259 print each property of a manager on one line.
  await using folder = await new TemporaryFiles().directory('programs-', {
    files: {
      systemctl:
        '#!/bin/sh\nprintf "Environment=first\\n\\nOther=third\\nVersion=263\\n"\n',
    },
  });
  await chmod(join(folder.path, 'systemctl'), 0o755);
  const manager = new Manager(['--user'], {
    env: { PATH: folder.path },
    clock: globalThis,
  });

  // Act
  const facts = await manager.show(['Environment', 'Version']);

  // Assert
  assert.deepEqual(facts, {
    Environment: 'first\n\nOther=third',
    Version: '263',
  });
});

type SystemManager = Manager<readonly [runtimeScope: '--system']>;

const ABORTED: {
  what: string;
  call: (manager: SystemManager, options: CancelOptions) => Promise<unknown>;
}[] = [
  {
    what: 'Manager.systemctl()',
    call: (manager, options) => manager.systemctl(['is-active'], options),
  },
  {
    what: 'Manager.systemctl() that failed and asks for the manager',
    call: (manager, options) => manager.systemctl(['fails'], options),
  },
  {
    what: 'Manager.state()',
    call: (manager, options) => manager.state(options),
  },
  {
    what: 'Manager.state() with `wait`',
    call: (manager, options) => manager.state({ ...options, wait: true }),
  },
  {
    what: 'Manager.show()',
    call: (manager, options) => manager.show(['Version'], options),
  },
  {
    what: 'Manager.units()',
    call: (manager, options) => manager.units({}, options),
  },
  {
    what: 'Manager.unitByPid()',
    call: (manager, options) => manager.unitByPid(1, options),
  },
  {
    what: 'Manager.machines()',
    call: (manager, options) => manager.machines(options),
  },
  {
    what: 'Manager.reload()',
    call: (manager, options) => manager.reload(options),
  },
  {
    what: 'Manager.reexecute()',
    call: (manager, options) => manager.reexecute(options),
  },
  {
    what: 'Manager.enqueueMarked()',
    call: (manager, options) => manager.enqueueMarked(options),
  },
  {
    what: 'Manager.exit()',
    call: (manager, options) => manager.exit(0, options),
  },
  {
    what: 'Manager.switchRoot()',
    call: (manager, options) => manager.switchRoot('/x', undefined, options),
  },
  {
    what: 'Jobs.list()',
    call: (manager, options) => new Jobs(manager).list(options),
  },
  {
    what: 'Jobs.order()',
    call: (manager, options) => new Jobs(manager).order(options),
  },
  {
    what: 'Jobs.cancel()',
    call: (manager, options) => new Jobs(manager).cancel([1], options),
  },
  {
    what: 'Jobs.cancelAll()',
    call: (manager, options) => new Jobs(manager).cancelAll(options),
  },
  {
    what: 'ManagerEnvironment.read()',
    call: (manager, options) => new ManagerEnvironment(manager).read(options),
  },
  {
    what: 'ManagerEnvironment.set()',
    call: (manager, options) =>
      new ManagerEnvironment(manager).set({ A: 'b' }, options),
  },
  {
    what: 'ManagerEnvironment.unset()',
    call: (manager, options) =>
      new ManagerEnvironment(manager).unset(['A'], options),
  },
  {
    what: 'ManagerSettings.logLevel()',
    call: (manager, options) => new ManagerSettings(manager).logLevel(options),
  },
  {
    what: 'ManagerSettings.setLogLevel()',
    call: (manager, options) =>
      new ManagerSettings(manager).setLogLevel('info', options),
  },
  {
    what: 'ManagerSettings.logTarget()',
    call: (manager, options) => new ManagerSettings(manager).logTarget(options),
  },
  {
    what: 'ManagerSettings.setLogTarget()',
    call: (manager, options) =>
      new ManagerSettings(manager).setLogTarget('auto', options),
  },
  {
    what: 'ManagerSettings.serviceWatchdogs()',
    call: (manager, options) =>
      new ManagerSettings(manager).serviceWatchdogs(options),
  },
  {
    what: 'ManagerSettings.setServiceWatchdogs()',
    call: (manager, options) =>
      new ManagerSettings(manager).setServiceWatchdogs(true, options),
  },
];

void test.each(ABORTED, ({ what, call }) =>
  test(`${what} rejects with the reason of its signal, aborted before the call or while systemctl runs, and leaves no systemctl`, async (t) => {
    // Arrange: no other folder is in the PATH of the manager, so no call can reach the systemctl of this machine. The stand-in runs until its folder is removed.
    await using folder = await new TemporaryFiles().directory('programs-', {
      files: {
        systemctl: `#!/bin/sh
case "$*" in *" fails") echo no >&2; exit 1;; esac
echo $$ >"\${0%/*}/pid"
PATH='${String(process.env['PATH'])}'
while [ -e "$0" ]; do sleep 0.05; done
`,
        pid: '',
      },
    });
    await chmod(join(folder.path, 'systemctl'), 0o755);
    const manager: SystemManager = new Manager(['--system'], {
      env: { PATH: folder.path },
      clock: globalThis,
    });
    const pid = async () =>
      Number(await readFile(join(folder.path, 'pid'), 'utf8'));
    const reason = new Error('enough');
    const isReason = (error: unknown) => error === reason;
    const controller = new AbortController();

    // Act and assert
    await assert.rejects(
      call(manager, { signal: AbortSignal.abort(reason) }),
      isReason,
    );
    assert.ok(!isRunning(await pid()));

    const rejected = assert.rejects(
      call(manager, { signal: controller.signal }),
      isReason,
    );
    const started = await poll(async () => (await pid()) || undefined, {
      interval: 5,
      signal: t.signal,
      clock: globalThis,
    });
    controller.abort(reason);
    await untilAborted(rejected, t.signal);
    assert.ok(!isRunning(started));
  }),
);

void test('Manager.state() with `wait` that is aborted between two looks rejects at once with the reason of its signal', async (t) => {
  // Arrange: no timer of the clock ever fires, so after its first look the call waits for the next one until the abort.
  await using folder = await new TemporaryFiles().directory('programs-', {
    files: { systemctl: '#!/bin/sh\necho starting\nexit 1\n' },
  });
  await chmod(join(folder.path, 'systemctl'), 0o755);
  const looked: PromiseWithResolvers<void> = Promise.withResolvers();
  const manager = new Manager(['--user'], {
    env: { PATH: folder.path },
    clock: {
      setTimeout: () => {
        looked.resolve();
      },
      clearTimeout: () => undefined,
      performance,
    },
  });
  const reason = new Error('enough');
  const controller = new AbortController();
  const ended = manager
    .state({ wait: true, signal: controller.signal })
    .catch((error: unknown) => error);
  await untilAborted(Promise.race([looked.promise, ended]), t.signal);

  // Act
  controller.abort(reason);

  // Assert
  const outcome = await Promise.race([ended, setImmediate('it still waits')]);
  assert.equal(outcome, reason);
});

/** The number of no process is 0. */
function isRunning(pid: number): boolean {
  if (pid === 0) return false;
  try {
    return process.kill(pid, 0);
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ESRCH')
      return false;
    throw error;
  }
}

void test.each(
  [
    { connection: ['--user'], hint: true },
    { connection: ['--system'], hint: false },
  ] satisfies { connection: OwnConnection; hint: boolean }[],
  ({ connection, hint }) =>
    test(`with ${connection[0]}, a program that does not reach the manager rejects with its own failure, and the manager is asked once more and no more`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('programs-', {
        files: {
          'systemd-run': '#!/bin/sh\necho first >&2\nexit 7\n',
          systemctl:
            '#!/bin/sh\necho "$*" >>"${0%/*}/asked"\necho second >&2\nexit 1\n',
        },
      });
      for (const name of ['systemd-run', 'systemctl'])
        await chmod(join(folder.path, name), 0o755);
      const run = new SystemdRun(connection, {
        env: { PATH: folder.path },
        clock: globalThis,
      });

      // Act
      const call = run.service({
        name: 'a.service',
        Service: { ExecStart: ['/bin/true'] },
      });

      // Assert
      await assert.rejects(call, (error) => {
        assert.ok(error instanceof ManagerUnavailableError, String(error));
        const { program, exitCode, stderr } = error;
        assert.deepEqual(
          { program, exitCode, stderr },
          { program: 'systemd-run', exitCode: 7, stderr: 'first\n' },
        );
        assert.equal(error.message.includes('XDG_RUNTIME_DIR'), hint);
        return true;
      });
      assert.equal(
        await readFile(join(folder.path, 'asked'), 'utf8'),
        `${connection[0]} --no-ask-password --no-pager show --property=Version\n`,
      );
    }),
);
