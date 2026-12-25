import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { chrootSystemctl } from './testing/chroot.ts';
import {
  DISTRIBUTIONS,
  type Machine,
  ROOT,
  RUNNER,
  SYSTEM_MANAGER,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './testing/machine.ts';

/** `rejected(call, kind)`: the error of a call, which is one of that class. */
const PRELUDE = `
  import assert from 'node:assert/strict';
  import { execFileSync } from 'node:child_process';
  import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
  import * as systemd from '@zukhruf/systemd';
  const options = { env: process.env, clock: globalThis };
  const rejected = async (call, kind) => {
    const [{ reason }] = await Promise.allSettled([call]);
    assert.ok(reason instanceof kind, reason);
    return reason;
  };
`;

/** The machine is its own other machine: `runner` can log in to it over ssh as `root` and as `runner`, and as nobody else. */
const SSH_SERVER = `
  ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
  install -d -m 700 /root/.ssh
  install -d -m 700 -o runner -g runner /home/runner/.ssh
  runuser -u runner -- ssh-keygen -q -t ed25519 -N '' -f /home/runner/.ssh/id_ed25519
  cp /home/runner/.ssh/id_ed25519.pub /root/.ssh/authorized_keys
  install -m 600 -o runner -g runner /home/runner/.ssh/id_ed25519.pub /home/runner/.ssh/authorized_keys
  echo "localhost $(cat /etc/ssh/ssh_host_ed25519_key.pub)" > /home/runner/.ssh/known_hosts
  systemctl start ssh.service
`;

/** The capsule `c`. Its service has a mount namespace of its own by `DynamicUser=`, which Docker refuses, so a user is made for it. systemd 259 refuses root the manager of a system user, so the uid is a regular one. */
const CAPSULE = `
  useradd --uid 1002 --no-create-home c-c
  mkdir -p /run/systemd/system/capsule@c.service.d
  printf '[Service]\\nDynamicUser=no\\n' > /run/systemd/system/capsule@c.service.d/user.conf
  systemctl daemon-reload
  systemctl start capsule@c.service
  runuser -u c-c -- mkdir -p /var/lib/capsules/c/.config/systemd/user
`;

/** What ssh needs in the chroot `/srv/root` to log in as `runner` does, and the folder that says that systemd booted the machine. */
const SSH_IN_CHROOT = `
  cd /
  cp --parents --dereference $(ldd /usr/bin/ssh | grep -o '/[^ )]*') /usr/bin/ssh /etc/passwd /etc/hosts /srv/root
  install -d -m 700 /srv/root/root/.ssh
  install -m 600 /home/runner/.ssh/id_ed25519 /home/runner/.ssh/known_hosts /srv/root/root/.ssh
  mkdir -p /srv/root/dev /srv/root/run/systemd/system
  mknod -m 666 /srv/root/dev/null c 1 3
`;

async function runAsRoot(machine: Machine, script: string): Promise<void> {
  const { exitCode, output } = await machine.exec({
    Cmd: ['sh', '-euc', script],
    ...ROOT,
  });
  assert.equal(exitCode, 0, output);
}

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`--host= reaches the manager of the other machine with each program, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await runAsRoot(machine, SSH_SERVER);

    // Act and assert
    await runProgram(
      machine,
      RUNNER,
      `
        ${PRELUDE}
        // What this user may not do here, root may do there.
        await rejected(new systemd.Manager(['--system'], options).reload(), systemd.PermissionDeniedError);
        const connection = ['--system', '--host=root@localhost'];
        const manager = new systemd.Manager(connection, options);
        await manager.reload();
        const timers = new systemd.Unit(manager, 'timers.target');
        await timers.stop();
        assert.equal((await timers.state()).activeState, 'inactive');
        await timers.start();
        assert.equal((await timers.state()).activeState, 'active');

        await new systemd.SystemdRun(connection, options).service({ name: 'far.service', Service: { ExecStart: ['/bin/sleep', 'infinity'] } });
        assert.equal((await new systemd.Service(manager, 'far.service').state()).activeState, 'active');

        await new systemd.Busctl(connection, options).scope({ name: 'far.scope', pids: [process.pid] });
        assert.match(await readFile('/proc/self/cgroup', 'utf8'), /\\/system\\.slice\\/far\\.scope$/m);

        const noMount = await rejected(new systemd.SystemdMount(connection, options).unmount('/mnt/none'), systemd.ProgramFailedError);
        assert.match(noMount.stderr, /not loaded/);

        const refused = await rejected(new systemd.Manager(['--system', '--host=runner@localhost'], options).reload(), systemd.PermissionDeniedError);
        assert.match(refused.cause.stderr, /: Access denied/);
      `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`--host= with a login that ssh refuses, or with no server: ManagerUnavailableError with the words of ssh, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await runAsRoot(machine, SSH_SERVER);

    // Act and assert
    await runProgram(
      machine,
      RUNNER,
      `
        ${PRELUDE}
        const refused = await rejected(new systemd.Manager(['--system', '--host=nobody@localhost'], options).reload(), systemd.ManagerUnavailableError);
        assert.match(refused.stderr, /^nobody@localhost: Permission denied \\(publickey/m);
        assert.doesNotMatch(refused.message, /XDG_RUNTIME_DIR/);

        const run = new systemd.SystemdRun(['--system', '--host=root@localhost:1'], options);
        const noServer = await rejected(run.service({ name: 'far.service', Service: { ExecStart: ['/bin/true'] } }), systemd.ManagerUnavailableError);
        assert.equal(noServer.program, 'systemd-run');
        assert.match(noServer.stderr, /^ssh: /);
      `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`--machine=<user>@.host reaches the manager as that user with each program, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
        ${PRELUDE}
        const connection = ['--user', '--machine=runner@.host'];
        const [program, ...args] = new systemd.SystemdRun(connection, options).command({ name: 'id.service', Service: { ExecStart: ['/usr/bin/id', '-u'] } }, 'pipes');
        assert.equal(execFileSync(program, args, { encoding: 'utf8' }), '1001\\n');

        // The manager of a user may not move a process of root.
        await rejected(new systemd.Busctl(connection, options).scope({ name: 'far.scope', pids: [process.pid] }), systemd.ProcessesNotMovedError);

        // Root itself would get "not loaded".
        const mount = new systemd.SystemdMount(['--system', '--machine=runner@.host'], options);
        await rejected(mount.unmount('/mnt/none'), systemd.PermissionDeniedError);
      `,
    );
    await runProgram(
      machine,
      RUNNER,
      `
        ${PRELUDE}
        const refused = await rejected(new systemd.Manager(['--system', '--machine=.host'], options).reload(), systemd.PermissionDeniedError);
        assert.match(refused.cause.stderr, /via machine transport/);
      `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`--capsule= reaches the manager of the capsule with each program that takes it, and only for root, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await runAsRoot(machine, CAPSULE);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
        ${PRELUDE}
        const connection = ['--capsule=c'];
        const manager = new systemd.Manager(connection, options);
        await writeFile('/var/lib/capsules/c/.config/systemd/user/a.service', '[Service]\\nExecStart=sleep infinity\\n[Install]\\nWantedBy=capsule@c.target\\n', { mode: 0o644 });
        await manager.reload();
        const files = new systemd.UnitFiles(manager);
        await files.enable(['a.service']);
        assert.equal(await files.state('a.service'), 'enabled');
        const unit = new systemd.Unit(manager, 'a.service');
        await unit.start();
        assert.equal((await unit.state()).activeState, 'active');

        const [program, ...args] = new systemd.SystemdRun(connection, options).command({ name: 'id.service', Service: { ExecStart: ['/usr/bin/id', '-u'] } }, 'pipes');
        assert.equal(execFileSync(program, args, { encoding: 'utf8' }), '1002\\n');

        // The manager of a capsule may not move a process of root.
        await rejected(new systemd.Busctl(connection, options).scope({ name: 'far.scope', pids: [process.pid] }), systemd.ProcessesNotMovedError);

        const missing = await rejected(new systemd.Manager(['--capsule=nope'], options).reload(), systemd.ManagerUnavailableError);
        assert.doesNotMatch(missing.message, /XDG_RUNTIME_DIR/);
      `,
    );
    await runProgram(
      machine,
      RUNNER,
      `
        ${PRELUDE}
        await rejected(new systemd.Manager(['--capsule=c'], options).reload(), systemd.PermissionDeniedError);
      `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a verb on unit files over --host= in a chroot changes the files of the other machine, and where systemd did not boot this one it rejects and changes none, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, [
      {
        name: 'a.service',
        text: '[Service]\nExecStart=sleep infinity\n[Install]\nWantedBy=multi-user.target\n',
      },
    ]);
    await runAsRoot(machine, SSH_SERVER);
    await chrootSystemctl(machine, '/srv/root', '/srv/bin/systemctl');
    await runAsRoot(machine, SSH_IN_CHROOT);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
        ${PRELUDE}
        const units = '/srv/root/etc/systemd/system';
        await mkdir(units, { recursive: true });
        await writeFile(units + '/a.service', '[Service]\\nExecStart=sleep infinity\\n[Install]\\nWantedBy=multi-user.target\\n', { mode: 0o644 });
        const inChroot = { ...options, env: { ...process.env, PATH: '/srv/bin:' + process.env.PATH } };
        const files = new systemd.UnitFiles(new systemd.Manager(['--system', '--host=root@localhost'], inChroot));
        const other = new systemd.UnitFiles(new systemd.Manager(['--system'], options));

        await files.enable(['a.service']);
        assert.equal(await other.state('a.service'), 'enabled');
        await files.disable(['a.service']);
        assert.equal(await other.state('a.service'), 'disabled');
        assert.deepEqual(await readdir(units), ['a.service']);

        // What sd_booted(3) looks for.
        await rename('/run/systemd/system', '/run/systemd/away');
        await rejected(files.enable(['a.service']), systemd.ClientSideInstallError);
        await rename('/run/systemd/away', '/run/systemd/system');
        assert.equal(await other.state('a.service'), 'disabled');
        assert.deepEqual(await readdir(units), ['a.service']);
      `,
    );
  }),
);
