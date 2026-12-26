import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import {
  DEBIAN,
  DISTRIBUTIONS,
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
  distributions: readonly Distribution[];
  login: Login;
  /** Gets `user` and `system`, the two managers of the machine, and `install(name, lines)`, which writes a unit file of the user, and the waits of `WAIT_FOR`, and asserts what the calls give. */
  module: string;
}

const OUTCOMES: Outcome[] = [
  {
    outcome:
      'state() of a manager that starts is `starting`, and with `wait` it resolves when the start is over',
    distributions: DISTRIBUTIONS,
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
      'state() with `wait` also waits while the manager is `initializing`, and gives the state after the start, such as `degraded`',
    distributions: DISTRIBUTIONS,
    login: ROOT,
    module: `
      await install('early.service', '[Unit]', 'DefaultDependencies=no', 'Before=basic.target', '[Service]', 'Type=oneshot', "ExecStart=sh -c 'until [ -e /tmp/go ]; do sleep 0.05; done; exit 1'", '[Install]', 'WantedBy=basic.target');
      await new systemd.Manager(['--user', '--machine=runner@.host'], options).systemctl(['enable', '--', 'early.service']);
      await system.systemctl(['stop', '--', 'user@1001.service']);
      await system.systemctl(['start', '--no-block', '--', 'user@1001.service']);
      // A connection with --machine= waits for the manager to be ready, and that is after \`initializing\`. The private socket of the manager is there before.
      process.env.XDG_RUNTIME_DIR = '/run/user/1001';
      process.setgid(1001);
      process.setuid(1001);
      const first = await waitFor(async () => {
        const state = await user.state().catch((error) => error);
        // Until the manager listens. When it begins to between the call and the question why the call failed, that is a ProgramFailedError.
        if (state instanceof systemd.ProgramError) throw state;
        // Another error ends the wait, and fails below.
        if (!Error.isError(state)) assert.equal(state, 'initializing');
        return state;
      });
      assert.equal(first, 'initializing');
      await assert.rejects(user.state({ wait: true, signal: AbortSignal.timeout(1000) }), { name: 'TimeoutError' });
      await writeFile('/tmp/go', '');
      const started = user.state({ wait: true });
      assert.equal(await waitFor(() => started), 'degraded');
    `,
  },
  {
    outcome:
      'state() with `wait` resolves with `stopping` when the manager begins to stop before its start is over',
    distributions: DISTRIBUTIONS,
    login: ROOT,
    module: `
      // The manager is \`stopping\` until /tmp/stopped is there.
      await install('slow.service', '[Service]', 'Type=oneshot', 'ExecStart=sleep infinity', "ExecStopPost=sh -c 'until [ -e /tmp/stopped ]; do sleep 0.05; done'", '[Install]', 'WantedBy=default.target');
      await startingRunner();
      const ended = user.state({ wait: true });
      await delay(1000);
      assert.equal(await user.state(), 'starting');
      await user.systemctl(['start', '--no-block', '--', 'exit.target']);
      assert.equal(await waitFor(() => ended), 'stopping');
      await writeFile('/tmp/stopped', '');
    `,
  },
  {
    outcome:
      'state() with `wait` rejects with the error of a look that fails, such as ManagerUnavailableError when the manager is gone',
    distributions: DISTRIBUTIONS,
    login: ROOT,
    module: `
      await install('slow.service', '[Service]', 'Type=oneshot', 'ExecStart=sleep infinity', '[Install]', 'WantedBy=default.target');
      await startingRunner();
      const lost = assert.rejects(user.state({ wait: true }), (error) => {
        assert.ok(error instanceof systemd.ManagerUnavailableError, error);
        assert.ok(error.args.includes('is-system-running'), error);
        return true;
      });
      await delay(1000);
      assert.equal(await user.state(), 'starting');
      process.kill(await runnerPid(), 'SIGKILL');
      await waitFor(() => lost);
    `,
  },
  {
    outcome:
      'state() with `wait` resolves with `unknown` when a look loses the manager and the question after it reaches the manager that came back',
    distributions: DISTRIBUTIONS,
    login: ROOT,
    module: `
      const again = '/etc/systemd/system/user@1001.service.d';
      await mkdir(again, { recursive: true });
      await writeFile(again + '/again.conf', '[Service]\\nRestart=always\\nRestartSec=0\\n', { mode: 0o644 });
      await system.reload();
      await install('slow.service', '[Service]', 'Type=oneshot', 'ExecStart=sleep infinity', '[Install]', 'WantedBy=default.target');
      await startingRunner();
      const pid = await runnerPid();
      const bin = '/home/runner/bin';
      await mkdir(bin);
      const script = [
        '#!/bin/sh',
        'case "$*" in',
        // The second look asks a manager that is stopped, so it waits for its answer.
        '*is-system-running) test -e /home/runner/looked && kill -STOP ' + pid + '; : > /home/runner/looked;;',
        '*" show "*) until /usr/bin/systemctl --user show --property=Version >/dev/null 2>&1; do sleep 0.05; done;;',
        'esac',
        'exec /usr/bin/systemctl "$@"',
      ];
      await writeFile(bin + '/systemctl', script.join('\\n') + '\\n', { mode: 0o755 });
      const looking = new systemd.Manager(['--user'], { ...options, env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
      const ended = looking.state({ wait: true });
      // Inode 0: a connection that the manager has not accepted, and so the one of the second look.
      await waitFor(async () => assert.match(await readFile('/proc/net/unix', 'utf8'), / 0 \\/run\\/user\\/1001\\/systemd\\/private$/m));
      process.kill(pid, 'SIGKILL');
      assert.equal(await waitFor(() => ended), 'unknown');
    `,
  },
  {
    outcome:
      'state() of a manager that nobody reaches rejects with ManagerUnavailableError, also when systemctl prints `unknown`',
    distributions: DISTRIBUTIONS,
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
    distributions: DISTRIBUTIONS,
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
    distributions: DISTRIBUTIONS,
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
      'units() with no filter gives the units of the manager, also those that are not active',
    distributions: DISTRIBUTIONS,
    login: RUNNER,
    module: `
      for (const manager of [user, system]) {
        const units = await manager.units({});
        assert.ok(units.some(({ activeState }) => activeState === 'active'));
        assert.ok(units.some(({ activeState }) => activeState === 'inactive'));
      }
    `,
  },
  {
    outcome:
      'unitByPid() gives the unit of the process in that manager, and a process that is in none rejects with ProgramFailedError',
    distributions: DISTRIBUTIONS,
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
    distributions: DISTRIBUTIONS,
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
    outcome:
      'reload() reads a changed unit file, and the system manager refuses it to a user with PermissionDeniedError',
    distributions: DISTRIBUTIONS,
    login: RUNNER,
    module: `
      const description = () => user.systemctl(['show', '--property=Description', '--value', '--', 'r.service']);
      await install('r.service', '[Unit]', 'Description=first', '[Service]', 'ExecStart=sleep infinity');
      await user.reload();
      await user.systemctl(['start', '--', 'r.service']);
      await install('r.service', '[Unit]', 'Description=second', '[Service]', 'ExecStart=sleep infinity');
      assert.equal(await description(), 'first\\n');
      await user.reload();
      assert.equal(await description(), 'second\\n');
      const manager = (await new Command('pgrep', ['-u', 'runner', '-x', 'systemd'], options).run()).stdout.trim();
      assert.doesNotMatch(await readFile('/proc/' + manager + '/cmdline', 'utf8'), /--deserialize/);
      await assert.rejects(system.reload(), systemd.PermissionDeniedError);
    `,
  },
  {
    outcome:
      'reexecute() starts the manager again, and a service keeps its process',
    distributions: DISTRIBUTIONS,
    login: RUNNER,
    module: `
      const pid = () => user.systemctl(['show', '--property=MainPID', '--value', '--', 'k.service']);
      const manager = (await new Command('pgrep', ['-u', 'runner', '-x', 'systemd'], options).run()).stdout.trim();
      await install('k.service', '[Service]', 'ExecStart=sleep infinity');
      await user.reload();
      await user.systemctl(['start', '--', 'k.service']);
      const before = await pid();
      assert.notEqual(before, '0\\n');
      assert.doesNotMatch(await readFile('/proc/' + manager + '/cmdline', 'utf8'), /--deserialize/);
      await user.reexecute();
      assert.match(await readFile('/proc/' + manager + '/cmdline', 'utf8'), /--deserialize/);
      assert.equal(await pid(), before);
      await assert.rejects(system.reexecute(), systemd.PermissionDeniedError);
    `,
  },
  {
    outcome: 'enqueueMarked() restarts a unit that is marked, and no other',
    distributions: [DEBIAN],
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
      'enqueueMarked() is unknown to a systemd before 260: ProgramFailedError, and its `args` have the options that the caller gave',
    distributions: [UBUNTU],
    login: RUNNER,
    module: `
      for (const [given, passed] of [
        [undefined, []],
        [{ noBlock: true }, ['--no-block']],
      ])
        await assert.rejects(user.enqueueMarked(given), (error) => {
          assert.ok(error instanceof systemd.ProgramFailedError, error);
          assert.match(error.stderr, /Unknown command verb/);
          assert.deepEqual(error.args, ['--user', '--no-ask-password', '--no-pager', 'enqueue-marked', ...passed]);
          return true;
        });
    `,
  },
  {
    outcome:
      'show() of a property that this systemd does not have rejects with an error that names it, and has no value of the others',
    distributions: [UBUNTU],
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
      'switchRoot() outside an initrd: ProgramFailedError, and its `args` have the root, and the init only when it is given',
    distributions: DISTRIBUTIONS,
    login: ROOT,
    module: `
      for (const paths of [['/usr'], ['/usr', '/lib/systemd/systemd']])
        await assert.rejects(system.switchRoot(...paths), (error) => {
          assert.ok(error instanceof systemd.ProgramFailedError, error);
          assert.match(error.stderr, /Not in initrd/);
          assert.deepEqual(error.args, ['--system', '--no-ask-password', '--no-pager', 'switch-root', '--', ...paths]);
          return true;
        });
    `,
  },
  {
    outcome:
      'exit() ends the manager with the code, and a code that no process can have rejects with ProgramFailedError',
    distributions: DISTRIBUTIONS,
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

void test.each(
  OUTCOMES.flatMap(({ distributions, ...row }) =>
    distributions.map((distribution) => ({ ...row, distribution })),
  ),
  ({ outcome, login, module, distribution }) =>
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
          import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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
          const runnerPid = async () => Number((await new Command('pgrep', ['-u', 'runner', '-x', 'systemd'], options).run()).stdout);
          // Restarts the manager of the user, which then waits for \`slow.service\`, and makes this process one of that user. Its private socket needs no bus, which stops with the manager.
          const startingRunner = async () => {
            await new systemd.Manager(['--user', '--machine=runner@.host'], options).systemctl(['enable', '--', 'slow.service']);
            await system.systemctl(['restart', '--no-block', '--', 'user@1001.service']);
            process.env.XDG_RUNTIME_DIR = '/run/user/1001';
            process.setgid(1001);
            process.setuid(1001);
            await waitFor(async () => assert.equal(await user.state(), 'starting'));
          };
          ${module}
        `,
      );
    }),
);

void test('a call that systemctl would refuse or misread does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const manager = new Manager(['--user'], options);
  const far = new Manager(['--system', '--host=far'], options);
  const box = new Manager(['--system', '--machine=box'], options);
  const refused = [
    // @ts-expect-error `--type=` with no type
    () => manager.units({ types: [] }),
    // @ts-expect-error `--state=` with no state: 259 refuses it, and 263 lists each unit
    () => manager.units({ states: [] }),
    // @ts-expect-error the same `--state=`
    () => manager.units({ states: [''] }),
    // @ts-expect-error systemctl prints a list of words, and no units
    () => manager.units({ states: ['help'] }),
    // @ts-expect-error a state of a unit file: `--state=enabled` matches no unit
    () => manager.units({ states: ['enabled'] }),
    // @ts-expect-error `EnqueueMarkedJobs` has no job mode, and systemctl drops it
    () => manager.enqueueMarked({ jobMode: 'fail' }),
    // @ts-expect-error the state of the user manager in the row of this machine
    () => manager.machines(),
    // @ts-expect-error the machines of this machine, with the state of the far one
    () => far.machines(),
    // @ts-expect-error the same for a container
    () => box.machines(),
    // @ts-expect-error "Unknown unit type or load state 'services'."
    () => manager.units({ types: ['services'] }),
    // @ts-expect-error "Root path is not absolute"
    () => manager.switchRoot('sysroot'),
    // @ts-expect-error an option that is not passed is absent, not false
    () => manager.state({ wait: false }),
    // @ts-expect-error the folder of its unit files can be on another machine: UserManager and SystemManager install
    () => manager satisfies { install: unknown },
  ];
  assert.equal(refused.length, 13);
});
