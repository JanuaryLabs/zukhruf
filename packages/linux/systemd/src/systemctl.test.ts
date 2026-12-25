import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import { chrootSystemctl } from './testing/chroot.ts';
import {
  DISTRIBUTIONS,
  type Login,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';

const NO_BUS: Login = { User: 'runner', Env: [] };

/** `run(scope, ...args)`: a `systemctl()` of the manager of that scope. */
const PRELUDE = `
  import assert from 'node:assert/strict';
  import { execFileSync } from 'node:child_process';
  import { once } from 'node:events';
  import { mkdir, readFile, readlink, rename, rmdir, writeFile } from 'node:fs/promises';
  import { connect, createServer } from 'node:net';
  import { pipeline } from 'node:stream';
  import { ExitError, ProgramNotFoundError, SpawnRefusedError, StartError, WorkingDirectoryError } from '@zukhruf/process';
  import * as systemd from '@zukhruf/systemd';
  const run = (scope, ...args) =>
    new systemd.Manager([scope], { env: process.env, clock: globalThis }).systemctl(args);
`;

/** `REMOTES`: a connection of each transport that no machine answers. `FILE_CALLS`: each verb on unit files. `listing(root)`: the files that they change. */
const FILES_OF_OTHERS = `
  const REMOTES = [
    ['--system', '--host=nowhere.invalid'],
    ['--system', '--machine=nosuch'],
    ['--user', '--machine=nobody@nosuch'],
    ['--capsule=nosuch'],
  ];
  const FILE_CALLS = [
    ['enable', '--', 'inside.service'],
    ['is-enabled', '--', 'inside.service'],
    ['list-unit-files', '--output=json'],
    ['get-default'],
    ['reenable', '--', 'inside.service'],
    ['preset', '--', 'inside.service'],
    ['preset-all'],
    ['add-wants', '--', 'timers.target', 'inside.service'],
    ['add-requires', '--', 'timers.target', 'inside.service'],
    ['link', '--', '/srv/linked.service'],
    ['mask', '--', 'other.service'],
    ['unmask', '--', 'other.service'],
    ['set-default', '--', 'rescue.target'],
    ['revert', '--', 'inside.service'],
    ['disable', '--', 'inside.service'],
  ];
  const listing = (root) =>
    execFileSync('sh', ['-c', 'find "$1/etc/systemd" "$1/root/.config" -printf "%p %l\\\\n" 2>/dev/null | sort', 'sh', root], { encoding: 'utf8' });
`;

/** `module` runs after `PRELUDE`, and asserts what `systemctl()` gives. */
const OUTCOMES: { outcome: string; login: Login; module: string }[] = [
  {
    outcome:
      'systemctl is not on the PATH: SystemdUnavailableError, whose cause is the ProgramNotFoundError',
    login: RUNNER,
    module: `
      process.env.PATH = '/nowhere';
      await assert.rejects(run('--user', 'daemon-reload'), (error) => {
        assert.ok(error instanceof systemd.SystemdUnavailableError, error);
        assert.ok(error instanceof systemd.SystemdError);
        assert.ok(error.cause instanceof ProgramNotFoundError);
        return true;
      });
    `,
  },
  {
    outcome:
      'the folder of the calling program is deleted: the WorkingDirectoryError of @zukhruf/process, and not SystemdUnavailableError',
    login: RUNNER,
    module: `
      await mkdir('/tmp/deleted');
      process.chdir('/tmp/deleted');
      await rmdir('/tmp/deleted');
      await assert.rejects(run('--user', 'daemon-reload'), (error) => {
        assert.ok(error instanceof WorkingDirectoryError, error);
        assert.ok(!(error instanceof systemd.SystemdError));
        return true;
      });
    `,
  },
  {
    outcome:
      'no /bin/sh on the machine: the SpawnRefusedError of @zukhruf/process, and not SystemdUnavailableError',
    login: ROOT,
    module: `
      await rename('/bin/sh', '/bin/away');
      await assert.rejects(run('--system', 'daemon-reload'), (error) => {
        assert.ok(error instanceof SpawnRefusedError, error);
        assert.ok(!(error instanceof systemd.SystemdError));
        assert.equal(error.cause.message, 'spawn /bin/sh ENOENT');
        return true;
      });
    `,
  },
  {
    outcome:
      'a systemctl that this user may not run: the StartError of @zukhruf/process, and not SystemdUnavailableError',
    login: RUNNER,
    module: `
      await mkdir('/tmp/bin');
      await writeFile('/tmp/bin/systemctl', '#!/bin/sh\\n', { mode: 0o644 });
      process.env.PATH = '/tmp/bin';
      await assert.rejects(run('--user', 'daemon-reload'), (error) => {
        assert.ok(error instanceof StartError, error);
        assert.ok(!(error instanceof systemd.SystemdError));
        assert.equal(error.cause.code, 'EACCES');
        return true;
      });
    `,
  },
  {
    outcome:
      'systemctl gets four variables of env where they are set, LC_ALL=C and the switches of its verb, and nothing else',
    login: RUNNER,
    module: `
      await mkdir('/tmp/bin');
      const script = "require('node:fs').writeFileSync('/tmp/variables', JSON.stringify([Object.keys(process.env).sort(), process.env.LC_ALL]))";
      await writeFile('/tmp/bin/systemctl', '#!' + process.execPath + '\\n' + script + '\\n', { mode: 0o755 });
      const PATH = '/tmp/bin';
      const own = { XDG_RUNTIME_DIR: 'a', DBUS_SESSION_BUS_ADDRESS: 'b', SSH_AUTH_SOCK: 'c' };
      const others = { TOKEN: 'd', HOME: 'e', LANG: 'f', LC_ALL: 'g', SYSTEMD_UNIT_PATH: 'h', XDG_CONFIG_HOME: 'i', XDG_CONFIG_DIRS: 'j', XDG_DATA_HOME: 'k', XDG_DATA_DIRS: 'l' };
      const ASKS = ['daemon-reload'];
      const FILES = ['is-enabled', '--', 'a.service'];
      for (const [connection, args, env, names] of [
        [['--user'], FILES, { PATH }, ['LC_ALL', 'PATH']],
        [['--user'], FILES, { PATH, ...own, ...others }, ['DBUS_SESSION_BUS_ADDRESS', 'LC_ALL', 'PATH', 'SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR']],
        [['--system'], ASKS, { PATH, ...own, ...others }, ['DBUS_SESSION_BUS_ADDRESS', 'LC_ALL', 'PATH', 'SSH_AUTH_SOCK', 'SYSTEMD_IN_CHROOT', 'XDG_RUNTIME_DIR']],
        [['--system', '--host=a'], ASKS, { PATH, ...own, ...others }, ['DBUS_SESSION_BUS_ADDRESS', 'LC_ALL', 'PATH', 'SSH_AUTH_SOCK', 'SYSTEMD_IN_CHROOT', 'XDG_RUNTIME_DIR']],
        [['--system', '--host=a'], FILES, { PATH, ...own, ...others }, ['DBUS_SESSION_BUS_ADDRESS', 'LC_ALL', 'PATH', 'SSH_AUTH_SOCK', 'SYSTEMCTL_SKIP_SYSV', 'SYSTEMD_IN_CHROOT', 'XDG_RUNTIME_DIR']],
      ]) {
        await new systemd.Manager(connection, { env, clock: globalThis }).systemctl(args);
        assert.deepEqual(JSON.parse(await readFile('/tmp/variables', 'utf8')), [names, 'C'], connection.join(' ') + ' ' + args[0]);
      }
    `,
  },
  {
    outcome:
      'a unit that is not active: ProgramFailedError with the answer on stdout',
    login: RUNNER,
    module: `
      await assert.rejects(run('--user', 'is-active', '--', 'exit.target'), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.ok(error instanceof systemd.ProgramError);
        assert.equal(error.program, 'systemctl');
        assert.deepEqual(error.args, ['--user', '--no-ask-password', '--no-pager', 'is-active', '--', 'exit.target']);
        assert.equal(error.exitCode, 3);
        assert.equal(error.stdout, 'inactive\\n');
        assert.equal(error.stderr, '');
        assert.equal(error.message, 'systemctl exited with code 3 and wrote no text to stderr');
        return true;
      });
    `,
  },
  {
    outcome:
      'an answer that systemctl reads from the files with no user bus: ProgramFailedError, not ManagerUnavailableError',
    login: NO_BUS,
    module: `
      await assert.rejects(run('--user', 'is-enabled', '--root=/', '--', 'nope.service'), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.equal(error.exitCode, 4);
        assert.equal(error.stdout, 'not-found\\n');
        return true;
      });
    `,
  },
  {
    outcome:
      'a start and a reload that the system manager refuses to a user: PermissionDeniedError, with exit code 4 and 1 in its cause',
    login: RUNNER,
    module: `
      for (const [args, exitCode] of [[['start', '--', 'timers.target'], 4], [['daemon-reload'], 1]])
        await assert.rejects(run('--system', ...args), (error) => {
          assert.ok(error instanceof systemd.PermissionDeniedError, error);
          assert.ok(error.cause instanceof systemd.ProgramFailedError);
          assert.equal(error.cause.exitCode, exitCode);
          assert.match(error.cause.stderr, /: Access denied/);
          return true;
        });
    `,
  },
  {
    outcome:
      'no XDG_RUNTIME_DIR and no session bus: ManagerUnavailableError with the words of systemctl',
    login: NO_BUS,
    module: `
      await assert.rejects(run('--user', 'start', '--', 'nope.service'), (error) => {
        assert.ok(error instanceof systemd.ManagerUnavailableError, error);
        assert.ok(error instanceof systemd.ProgramError);
        assert.equal(error.exitCode, 1);
        assert.match(error.stderr, /^Failed to connect to user scope bus/);
        return true;
      });
    `,
  },
  {
    outcome: 'an unknown unit: ProgramFailedError with exit code 5',
    login: RUNNER,
    module: `
      await assert.rejects(run('--user', 'start', '--', 'nope.service'), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.equal(error.exitCode, 5);
        assert.match(error.stderr, /nope\\.service not found/);
        assert.equal(error.message, 'systemctl exited with code 5: ' + error.stderr.trim());
        return true;
      });
    `,
  },
  {
    outcome:
      'a signal that ends systemctl: the ExitError of @zukhruf/process with the signal',
    login: ROOT,
    module: `
      // systemctl waits for a oneshot service, and this one ends systemctl.
      await writeFile('/etc/systemd/system/killer.service', '[Service]\\nType=oneshot\\nExecStart=pkill -KILL -x systemctl\\n', { mode: 0o644 });
      await run('--system', 'daemon-reload');
      await assert.rejects(run('--system', 'start', '--', 'killer.service'), (error) => {
        assert.ok(error instanceof ExitError, error);
        assert.deepEqual(error.end, { signal: 'SIGKILL' });
        return true;
      });
    `,
  },
  {
    outcome:
      'a unit with RefuseManualStart=yes, for root: ProgramFailedError, though its exit code 4 is the one of a refused user',
    login: ROOT,
    module: `
      await writeFile('/etc/systemd/system/manual.service', '[Unit]\\nRefuseManualStart=yes\\n[Service]\\nExecStart=/bin/true\\n', { mode: 0o644 });
      await run('--system', 'daemon-reload');
      await assert.rejects(run('--system', 'start', '--', 'manual.service'), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.equal(error.exitCode, 4);
        assert.match(error.stderr, /may be requested by dependency only/);
        return true;
      });
    `,
  },
  {
    outcome:
      'a machine that systemd did not boot: each verb on unit files over a transport rejects with ClientSideInstallError and changes no file, and with no transport it works on the files of this machine',
    login: ROOT,
    module: `
      ${FILES_OF_OTHERS}
      const options = { env: process.env, clock: globalThis };
      for (const path of ['/etc/systemd/system/inside.service', '/srv/linked.service'])
        await writeFile(path, '[Service]\\nExecStart=/bin/true\\n[Install]\\nWantedBy=multi-user.target\\n', { mode: 0o644 });
      const before = listing('');
      const everyRemote = async (check) => {
        for (const connection of REMOTES) {
          const manager = new systemd.Manager(connection, options);
          for (const args of FILE_CALLS) await assert.rejects(manager.systemctl(args), (error) => check(error, connection, args));
        }
        assert.equal(listing(''), before);
      };

      // What sd_booted(3) looks for.
      await rename('/run/systemd/system', '/run/systemd/away');
      await everyRemote((error, connection, [verb]) => {
        assert.ok(error instanceof systemd.ClientSideInstallError, error);
        assert.ok(error instanceof systemd.SystemdError);
        assert.ok(!(error instanceof systemd.ProgramError));
        assert.deepEqual({ verb: error.verb, connection: error.connection }, { verb, connection });
        return true;
      });
      const files = new systemd.UnitFiles(new systemd.Manager(['--system'], options));
      await files.enable(['inside.service']);
      assert.equal(await files.state('inside.service'), 'enabled');
      await files.disable(['inside.service']);

      await rename('/run/systemd/away', '/run/systemd/system');
      await everyRemote((error) => {
        assert.ok(error instanceof systemd.ManagerUnavailableError, error);
        return true;
      });
    `,
  },
  {
    outcome:
      'a service with an init script on this machine, over a transport: the verbs on it ask the other manager and leave the links in /etc/rc*.d, and with no transport systemd 259 changes these',
    login: ROOT,
    module: `
      await writeFile('/etc/init.d/old', '#!/bin/sh\\n### BEGIN INIT INFO\\n# Provides: old\\n# Required-Start:\\n# Required-Stop:\\n# Default-Start: 2 3 4 5\\n# Default-Stop: 0 1 6\\n# Short-Description: old\\n### END INIT INFO\\n', { mode: 0o755 });
      const links = () => execFileSync('sh', ['-c', 'find /etc/rc*.d -name "*old" | sort'], { encoding: 'utf8' });
      const answer = (stdout) => (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.equal(error.stdout, stdout);
        return true;
      };
      const CALLS = [['enable', '--', 'old.service'], ['is-enabled', '--', 'old.service'], ['disable', '--', 'old.service']];
      assert.equal(links(), '');

      for (const connection of [['--system', '--host=nowhere.invalid'], ['--system', '--machine=nosuch']]) {
        const manager = new systemd.Manager(connection, { env: process.env, clock: globalThis });
        for (const args of CALLS) await assert.rejects(manager.systemctl(args), { name: 'ManagerUnavailableError' }, connection[1] + ' ' + args[0]);
      }
      assert.equal(links(), '');

      // An ssh whose other machine is this one: what changes in /etc/rc*.d did not come from the manager.
      await mkdir('/srv/bin');
      await writeFile('/srv/bin/ssh', '#!/bin/sh\\nexec systemd-stdio-bridge\\n', { mode: 0o755 });
      const other = new systemd.Manager(['--system', '--host=other'], { env: { PATH: '/srv/bin:' + process.env.PATH }, clock: globalThis });
      const files = new systemd.UnitFiles(other);
      await assert.rejects(other.systemctl(['is-enabled', '--', 'old.service']), answer('not-found\\n'));
      await writeFile('/etc/systemd/system/old.service', '[Service]\\nExecStart=/bin/true\\n[Install]\\nWantedBy=multi-user.target\\n', { mode: 0o644 });
      await files.enable(['old.service']);
      assert.equal(await files.state('old.service'), 'enabled');
      await files.disable(['old.service']);
      assert.equal(await files.state('old.service'), 'disabled');
      assert.equal(links(), '');

      const { Version } = await other.show(['Version']);
      await new systemd.UnitFiles(new systemd.Manager(['--system'], { env: process.env, clock: globalThis })).enable(['old.service']);
      assert.equal(links() !== '', Version.startsWith('259'));
    `,
  },
  {
    outcome:
      'a user who may not reach the manager of another user over --machine=: PermissionDeniedError of each program',
    login: RUNNER,
    module: `
      const options = { env: process.env, clock: globalThis };
      const connection = ['--user', '--machine=nobody@.host'];
      const calls = [
        new systemd.Service(new systemd.Manager(connection, options), 'a.service').start(),
        new systemd.Manager(connection, options).state(),
        new systemd.SystemdRun(connection, options).service({ name: 'a.service', Service: { ExecStart: ['/bin/true'] } }),
        new systemd.Busctl(connection, options).scope({ name: 'a.scope', pids: [process.pid] }),
      ];
      for (const { reason: error } of await Promise.allSettled(calls)) {
        assert.ok(error instanceof systemd.PermissionDeniedError, error);
        assert.match(error.cause.stderr, /^Failed to connect to system scope bus via machine transport: Permission denied$/m);
      }
    `,
  },
  {
    outcome:
      'the user manager of somebody else at XDG_RUNTIME_DIR: PermissionDeniedError of each program',
    login: ROOT,
    module: `
      const options = { env: { ...process.env, XDG_RUNTIME_DIR: '/run/user/1001' }, clock: globalThis };
      const calls = [
        new systemd.Manager(['--user'], options).reload(),
        new systemd.SystemdRun(['--user'], options).service({ name: 'a.service', Service: { ExecStart: ['/bin/true'] } }),
        new systemd.Busctl(['--user'], options).scope({ name: 'a.scope', pids: [process.pid] }),
      ];
      for (const { reason: error } of await Promise.allSettled(calls)) assert.ok(error instanceof systemd.PermissionDeniedError, error);
    `,
  },
];

/** `module` runs after `PRELUDE`, as root, where the systemctl of `/srv/bin` runs in the chroot `/srv/root`. */
const CHROOT_OUTCOMES: { outcome: string; module: string }[] = [
  {
    outcome:
      'a chroot with no way to the manager: each verb that asks it rejects with ManagerUnavailableError, and the unit files of the chroot change',
    module: `
      const root = '/srv/root';
      await mkdir(root + '/etc/systemd/system', { recursive: true });
      await writeFile(root + '/etc/systemd/system/inside.service', '[Service]\\nExecStart=/bin/true\\n[Install]\\nWantedBy=multi-user.target\\n', { mode: 0o644 });
      const manager = new systemd.Manager(['--system'], { env: { PATH: '/srv/bin' }, clock: globalThis });
      const files = new systemd.UnitFiles(manager);

      const calls = [
        () => new systemd.Service(manager, 'inside.service').start(),
        () => new systemd.Service(manager, 'inside.service').state(),
        () => manager.reload(),
        () => manager.show(['Version']),
      ];
      for (const call of calls)
        await assert.rejects(call(), (error) => {
          assert.ok(error instanceof systemd.ManagerUnavailableError, error);
          assert.match(error.stderr, /^Failed to connect to system scope bus via local transport/m);
          assert.doesNotMatch(error.message, /XDG_RUNTIME_DIR/);
          return true;
        });
      assert.equal(await manager.state(), 'offline');
      await files.enable(['inside.service']);
      assert.equal(await readlink(root + '/etc/systemd/system/multi-user.target.wants/inside.service'), '/etc/systemd/system/inside.service');
      assert.equal(await files.state('inside.service'), 'enabled');
      await files.disable(['inside.service']);
      await files.mask(['other.service']);
      assert.equal(await files.state('other.service'), 'masked');
      await assert.rejects(files.enable(['nope.service']), systemd.UnitNotFoundError);
    `,
  },
  {
    outcome:
      'a chroot with a way to the manager: a verb asks the manager, and the unit files are those of the chroot',
    module: `
      const root = '/srv/root';
      await mkdir(root + '/etc/systemd/system', { recursive: true });
      await writeFile(root + '/etc/systemd/system/inside.service', '[Service]\\nExecStart=/bin/true\\n[Install]\\nWantedBy=multi-user.target\\n', { mode: 0o644 });
      const manager = new systemd.Manager(['--system'], { env: { PATH: '/srv/bin' }, clock: globalThis });
      const files = new systemd.UnitFiles(manager);

      const host = new systemd.Manager(['--system'], { env: process.env, clock: globalThis });
      await writeFile('/etc/systemd/system/inside.service', '[Service]\\nExecStart=sleep infinity\\n[Install]\\nWantedBy=multi-user.target\\n', { mode: 0o644 });
      await host.reload();
      // The way of the root to the manager: what a chroot with the /run of the machine has.
      await mkdir(root + '/run/systemd/system', { recursive: true });
      const way = createServer((client) => {
        const bus = connect('/run/systemd/private');
        pipeline(client, bus, client, () => undefined);
      });
      await once(way.listen(root + '/run/systemd/private'), 'listening');
      try {
        await new systemd.Service(manager, 'inside.service').start();
        assert.equal((await new systemd.Service(host, 'inside.service').state()).activeState, 'active');
        assert.deepEqual(await manager.show(['Version']), await host.show(['Version']));
        await files.enable(['inside.service']);
        assert.equal(await files.state('inside.service'), 'enabled');
        assert.equal(await new systemd.UnitFiles(host).state('inside.service'), 'disabled');
      } finally {
        way.close();
      }
    `,
  },
  {
    outcome:
      'a chroot of a machine that systemd booted, over a transport that nobody answers: each verb on unit files rejects with ManagerUnavailableError, and changes no file of the chroot',
    module: `
      ${FILES_OF_OTHERS}
      const root = '/srv/root';
      for (const folder of ['/etc/systemd/system', '/srv', '/run/systemd/system']) await mkdir(root + folder, { recursive: true });
      for (const path of ['/etc/systemd/system/inside.service', '/srv/linked.service'])
        await writeFile(root + path, '[Service]\\nExecStart=/bin/true\\n[Install]\\nWantedBy=multi-user.target\\n', { mode: 0o644 });

      const before = listing(root);
      assert.match(before, /inside\\.service/);
      for (const connection of REMOTES) {
        const manager = new systemd.Manager(connection, { env: { PATH: '/srv/bin' }, clock: globalThis });
        for (const args of FILE_CALLS)
          await assert.rejects(manager.systemctl(args), { name: 'ManagerUnavailableError' }, connection.join(' ') + ' ' + args[0]);
      }
      assert.equal(listing(root), before);
    `,
  },
];

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    OUTCOMES.map((row) => ({ ...row, distribution })),
  ),
  ({ outcome, login, module, distribution }) =>
    test(`${outcome}, on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);

      // Act and assert
      await runProgram(machine, login, PRELUDE + module);
    }),
);

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    CHROOT_OUTCOMES.map((row) => ({ ...row, distribution })),
  ),
  ({ outcome, module, distribution }) =>
    test(`${outcome}, on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);
      await chrootSystemctl(machine, '/srv/root', '/srv/bin/systemctl');

      // Act and assert
      await runProgram(machine, ROOT, PRELUDE + module);
    }),
);

void test('the user manager of another host does not compile, because systemctl refuses it', () => {
  const options = { env: {}, clock: globalThis };
  const system = new Manager(['--system', '--host=root@example.com'], options);
  // @ts-expect-error "Cannot access user instance remotely."
  const user = new Manager(['--user', '--host=root@example.com'], options);
  assert.equal(system.connection[0], '--system');
  assert.equal(user.connection[0], '--user');
});
