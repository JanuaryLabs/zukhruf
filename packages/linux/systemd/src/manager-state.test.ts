import { test } from '@zukhruf/parameterized-test';

import {
  DEBIAN,
  type Distribution,
  type Login,
  ROOT,
  RUNNER,
  UBUNTU,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';

interface Outcome {
  outcome: string;
  distribution: Distribution;
  login: Login;
  /** Gets `user` and `system`, the two managers of the machine, and `install(name, lines)`, which writes a unit file of the user, and the waits of `WAIT_FOR`, and asserts what the calls give. */
  module: string;
}

const OUTCOMES: Outcome[] = [
  {
    outcome:
      'state() of a manager that starts is `starting`, and with `wait` it resolves when the start is over',
    distribution: DEBIAN,
    login: ROOT,
    module: `
      const runner = new systemd.Manager(['--user', '--machine=runner@.host'], options);
      await install('slow.service', '[Service]', 'Type=oneshot', "ExecStart=sh -c 'until [ -e /tmp/go ]; do sleep 0.05; done'", '[Install]', 'WantedBy=default.target');
      await runner.reload();
      await runner.systemctl(['enable', '--', 'slow.service']);
      await system.systemctl(['restart', '--', 'user@1001.service']);
      assert.equal(await runner.state(), 'starting');
      await assert.rejects(runner.state({ wait: true, signal: AbortSignal.timeout(1000) }), { name: 'TimeoutError' });
      // The start ends one second after the call began.
      const started = runner.state({ wait: true });
      const [state] = await Promise.all([
        waitFor(() => started),
        delay(1000).then(() => writeFile('/tmp/go', '')),
      ]);
      assert.equal(state, 'running');
      assert.equal(await runner.state(), 'running');
      assert.equal(await runner.state({ wait: true }), 'running');
    `,
  },
  {
    outcome:
      'state() of a manager that nobody reaches rejects with ManagerUnavailableError, also when systemctl prints `unknown`',
    distribution: DEBIAN,
    login: ROOT,
    module: `
      for (const connection of [['--user'], ['--system', '--machine=nope']])
        await assert.rejects(new systemd.Manager(connection, options).state(), (error) => {
          assert.ok(error instanceof systemd.ManagerUnavailableError, error);
          return true;
        });
      // What systemctl prints when it loses the manager after it connected to it.
      await mkdir('/opt/bin');
      await writeFile('/opt/bin/systemctl', '#!/bin/sh\\necho unknown\\necho "Failed to query system state: Connection reset by peer" >&2\\nexit 1\\n', { mode: 0o755 });
      await assert.rejects(new systemd.Manager(['--system'], { ...options, env: { PATH: '/opt/bin' } }).state(), (error) => {
        assert.ok(error instanceof systemd.ManagerUnavailableError, error);
        assert.equal(error.stdout, 'unknown\\n');
        return true;
      });
    `,
  },
  {
    outcome:
      'state() on a machine that systemd did not start is `offline`, as sd_booted(3) tells it',
    distribution: DEBIAN,
    login: ROOT,
    module: `
      const booted = '/run/systemd/system';
      await rename(booted, '/run/systemd/away');
      const state = await system.state();
      await rename('/run/systemd/away', booted);
      assert.equal(state, 'offline');
    `,
  },
  {
    outcome:
      'state() after a unit failed is `degraded`, and units() gives the units that fit each part of the filter',
    distribution: DEBIAN,
    login: RUNNER,
    module: `
      await install('com.example.a.service', '[Unit]', 'Description=A "b" é', '[Service]', 'ExecStart=sleep infinity');
      await install('com.example.b.service', '[Service]', 'Type=oneshot', 'ExecStart=false');
      await install('com.example.c.timer', '[Timer]', 'OnActiveSec=1h', 'Unit=com.example.b.service');
      await user.reload();
      await user.systemctl(['start', '--', 'com.example.a.service', 'com.example.c.timer']);
      await assert.rejects(user.systemctl(['start', '--', 'com.example.b.service']), systemd.ProgramFailedError);
      assert.equal(await user.state(), 'degraded');
      const a = { name: 'com.example.a.service', loadState: 'loaded', activeState: 'active', subState: 'running', description: 'A "b" é' };
      const b = { name: 'com.example.b.service', loadState: 'loaded', activeState: 'failed', subState: 'failed', description: 'com.example.b.service' };
      const c = { name: 'com.example.c.timer', loadState: 'loaded', activeState: 'active', subState: 'waiting', description: 'com.example.c.timer' };
      const patterns = ['com.example.*'];
      assert.deepEqual(await user.units({ patterns }), [a, b, c]);
      assert.deepEqual(await user.units({ patterns, types: ['timer'] }), [c]);
      assert.deepEqual(await user.units({ patterns, types: ['timer', 'service'], states: ['failed', 'waiting'] }), [b, c]);
      assert.deepEqual(await user.units({ states: ['failed'] }), [b]);
      assert.deepEqual(await user.units({ patterns: ['com.example.nope.*'] }), []);
      assert.deepEqual((await user.units({ patterns: ['-.slice'] })).map(({ name }) => name), ['-.slice']);
    `,
  },
  {
    outcome:
      'unitByPid() gives the unit of the process in that manager, and a process that is in none rejects with ProgramFailedError',
    distribution: DEBIAN,
    login: RUNNER,
    module: `
      assert.equal(await system.unitByPid(1), 'init.scope');
      const { stdout } = await new Command('pgrep', ['-u', 'runner', '-x', 'systemd'], options).run();
      assert.equal(await system.unitByPid(Number(stdout)), 'user@1001.service');
      assert.equal(await user.unitByPid(Number(stdout)), 'init.scope');
      await assert.rejects(user.unitByPid(1), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.match(error.stderr, /does not belong to any loaded unit/);
        return true;
      });
      await assert.rejects(user.unitByPid(-1), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.match(error.stderr, /Invalid PID specified: -1/);
        return true;
      });
      const bin = '/home/runner/bin';
      await mkdir(bin);
      await writeFile(bin + '/systemctl', '#!/bin/sh\\necho text-of-the-answer\\n', { mode: 0o755 });
      await assert.rejects(new systemd.Manager(['--user'], { ...options, env: { PATH: bin } }).unitByPid(1), (error) => {
        assert.doesNotMatch(inspect(error, { depth: Infinity, showHidden: true }), /text-of-the-answer/);
        assert.equal(error.message, 'systemctl whoami gave no name of a unit');
        return true;
      });
    `,
  },
  {
    outcome:
      'machines() gives this machine by its own name, and a container whose manager does not answer as `unknown` with no counts',
    distribution: DEBIAN,
    login: ROOT,
    module: `
      const host = { kind: 'host', name: hostname(), state: 'running', failedUnits: 0, jobs: 0 };
      assert.deepEqual(await system.machines(), [host]);
      await mkdir('/run/systemd/machines', { recursive: true });
      await writeFile('/run/systemd/machines/box', 'NAME=box\\nCLASS=container\\nLEADER=999999\\n');
      assert.deepEqual(await system.machines(), [host, { kind: 'container', name: 'box', state: 'unknown' }]);
    `,
  },
  {
    outcome: 'enqueueMarked() restarts a unit that is marked, and no other',
    distribution: DEBIAN,
    login: RUNNER,
    module: `
      const pid = (name) => user.systemctl(['show', '--property=MainPID', '--value', '--', name]);
      for (const name of ['m.service', 'n.service']) await install(name, '[Service]', 'ExecStart=sleep infinity');
      await user.reload();
      await user.systemctl(['start', '--', 'm.service', 'n.service']);
      const [m, n] = [await pid('m.service'), await pid('n.service')];
      await user.systemctl(['set-property', '--runtime', '--', 'm.service', 'Markers=needs-restart']);
      await user.enqueueMarked();
      assert.notEqual(await pid('m.service'), m);
      assert.equal(await pid('n.service'), n);
    `,
  },
  {
    outcome:
      'show() of a property that this systemd does not have rejects with an error that names it, and has no value of the others',
    distribution: UBUNTU,
    login: RUNNER,
    module: `
      await user.systemctl(['set-environment', 'NOTE=of-the-manager']);
      const { Environment } = await user.show(['Environment']);
      assert.match(Environment, /NOTE=of-the-manager/);
      await assert.rejects(user.show(['Environment', 'KExecCount']), (error) => {
        assert.equal(error.message, 'systemctl show gave no KExecCount');
        assert.doesNotMatch(inspect(error), /of-the-manager/);
        return true;
      });
    `,
  },
  {
    outcome:
      'exit() ends the manager with the code, and a code that no process can have rejects with ProgramFailedError',
    distribution: DEBIAN,
    login: ROOT,
    module: `
      const runner = new systemd.Manager(['--user', '--machine=runner@.host'], options);
      for (const code of [256, -1])
        await assert.rejects(runner.exit(code), (error) => {
          assert.ok(error instanceof systemd.ProgramFailedError, error);
          assert.match(error.stderr, /Invalid exit code/);
          return true;
        });
      await runner.exit(3);
      const ended = () => system.systemctl(['show', '--property=ExecMainStatus', '--value', '--', 'user@1001.service']);
      await waitFor(async () => assert.notEqual(await ended(), '0\\n'));
      assert.equal(await ended(), '3\\n');
    `,
  },
];

void test.each(OUTCOMES, ({ outcome, login, module, distribution }) =>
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
          import { mkdir, rename, writeFile } from 'node:fs/promises';
          import { hostname } from 'node:os';
          import { setTimeout as delay } from 'node:timers/promises';
          import { inspect } from 'node:util';
          import { Command } from '@zukhruf/process';
          import * as systemd from '@zukhruf/systemd';
          const options = { env: process.env, clock: globalThis };
          const user = new systemd.Manager(['--user'], options);
          const system = new systemd.Manager(['--system'], options);
          const install = async (name, ...lines) => {
            const folder = '/home/runner/.config/systemd/user';
            await mkdir(folder, { recursive: true });
            await writeFile(folder + '/' + name, lines.join('\\n') + '\\n', { mode: 0o644 });
            // Root makes the folder, and the manager of the user must make the links of \`enable\` in it.
            await new Command('chown', ['-R', 'runner:', '/home/runner/.config'], options).run();
          };
          ${module}
        `,
    );
  }),
);
