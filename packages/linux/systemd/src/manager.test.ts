import assert from 'node:assert/strict';
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { poll, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { TestClock } from '@zukhruf/testing/clock';

import { Manager } from './manager.ts';
import { DEBIAN, RUNNER, runProgram, startMachine } from './testing/machine.ts';

void test('a program that asks its user manager for the Version gets the one that systemctl --version of the same machine prints', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);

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
  assert.equal(printed?.[1], String(DEBIAN.release), systemctl.output);
  assert.deepEqual(JSON.parse(stdout), { Version: printed[2] });
});

type SystemManager = Manager<readonly [runtimeScope: '--system']>;

void test('Manager.systemctl() rejects with the reason of its signal, aborted before the call or while systemctl runs, and leaves no systemctl', async (t) => {
  // Arrange: no other folder is in the PATH of the manager, so no call can reach the systemctl of this machine. The stand-in runs until its folder is removed.
  await using folder = await new TemporaryFiles().directory('programs-', {
    files: {
      systemctl: `#!/bin/sh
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
    manager.systemctl(['is-active'], { signal: AbortSignal.abort(reason) }),
    isReason,
  );
  assert.ok(!isRunning(await pid()));

  const rejected = assert.rejects(
    manager.systemctl(['is-active'], { signal: controller.signal }),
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
});

void test('Manager.state() with `wait` that is aborted between two looks rejects at once with the reason of its signal', async (t) => {
  // Arrange: the test never moves the clock, so after its first look the call waits for the next one until the abort.
  await using folder = await new TemporaryFiles().directory('programs-', {
    files: { systemctl: '#!/bin/sh\necho starting\nexit 1\n' },
  });
  await chmod(join(folder.path, 'systemctl'), 0o755);
  await using clock = new TestClock(t, 0);
  const manager = new Manager(['--user'], {
    env: { PATH: folder.path },
    clock,
  });
  const reason = new Error('enough');
  const controller = new AbortController();
  const ended = manager
    .state({ wait: true, signal: controller.signal })
    .catch((error: unknown) => error);
  await Promise.race([
    waitFor(() => assert.equal(clock.countTimers(), 1), { signal: t.signal }),
    ended,
  ]);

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
