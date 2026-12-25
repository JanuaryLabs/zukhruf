import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DropInFile } from './drop-in-file.ts';
import { ServiceFile } from './service-file.ts';
import {
  DISTRIBUTIONS,
  type Machine,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { UserManager } from './user-manager.ts';

async function runAsRoot(machine: Machine, command: string): Promise<void> {
  const { exitCode, output } = await machine.exec({
    Cmd: ['sh', '-c', command],
    ...ROOT,
  });
  assert.equal(exitCode, 0, output);
}

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`folder() follows the running manager, also with signs of the shell in its path, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles([
      {
        path: '/etc/systemd/system/user@1001.service.d/config.conf',
        data: String.raw`[Service]
Environment="XDG_CONFIG_HOME=/home/runner/my \"$c\\d'e"
`,
        mode: 0o644,
      },
    ]);
    await runAsRoot(
      machine,
      'systemctl daemon-reload && systemctl restart user@1001.service',
    );

    // Act and assert
    await runProgram(
      machine,
      RUNNER,
      `
      import assert from 'node:assert/strict';
      import { access } from 'node:fs/promises';
      import { UnitFiles, UserManager } from '@zukhruf/systemd';
      const manager = new UserManager({ env: process.env, clock: globalThis });
      const moved = String.raw\`/home/runner/my "$c\\d'e/systemd/user\`;
      assert.equal(await manager.folder(), moved);
      await manager.install([{
        manager: 'any',
        name: 'here.service',
        text: '[Service]\\nExecStart=/bin/sleep 600\\n[Install]\\nWantedBy=timers.target\\n',
      }]);
      assert.equal(await new UnitFiles(manager).state('here.service'), 'enabled');
      await access(moved + '/here.service');
    `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`folder() rejects when no manager gives it an answer: no way to one, one that refuses the connection, one that is not running, and no systemctl, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    const rejects = (name: string, env = 'process.env') => `
      import assert from 'node:assert/strict';
      import { UserManager } from '@zukhruf/systemd';
      const manager = new UserManager({ env: ${env}, clock: globalThis });
      await assert.rejects(manager.folder(), { name: '${name}' });
    `;
    await runAsRoot(machine, 'useradd --uid 1002 other');

    // Act and assert
    await runProgram(
      machine,
      { User: RUNNER.User, Env: [] },
      rejects('ManagerUnavailableError'),
    );
    await runProgram(
      machine,
      { User: 'other', Env: RUNNER.Env },
      rejects('PermissionDeniedError'),
    );
    await runProgram(
      machine,
      RUNNER,
      rejects(
        'SystemdUnavailableError',
        "{ ...process.env, PATH: '/nowhere' }",
      ),
    );
    await runAsRoot(machine, 'systemctl stop user@1001.service');
    await runProgram(machine, RUNNER, rejects('ManagerUnavailableError'));
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`folder() of a manager with a SYSTEMD_UNIT_PATH of its own rejects when no entry is a folder of a user, and gives /etc/systemd/user when that is the only one, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    // The manager needs the units of the distribution, here in a folder with another name.
    await runAsRoot(machine, 'ln -s /usr/lib/systemd/user /opt/units');
    const restartWith = async (unitPath: string) => {
      await machine.writeFiles([
        {
          path: '/etc/systemd/system/user@1001.service.d/path.conf',
          data: `[Service]\nEnvironment=SYSTEMD_UNIT_PATH=${unitPath}\n`,
          mode: 0o644,
        },
      ]);
      await runAsRoot(
        machine,
        'systemctl daemon-reload && systemctl restart user@1001.service',
      );
    };
    const prelude = `
      import assert from 'node:assert/strict';
      import { UserManager } from '@zukhruf/systemd';
      const manager = new UserManager({ env: process.env, clock: globalThis });
    `;

    // Act and assert
    await restartWith('/opt/units');
    await runProgram(
      machine,
      RUNNER,
      `
      ${prelude}
      await assert.rejects(manager.folder(), { name: 'Error', message: /UnitPath/ });
    `,
    );
    await restartWith('/etc/systemd/user:/opt/units');
    await runProgram(
      machine,
      RUNNER,
      `
      ${prelude}
      assert.equal(await manager.folder(), '/etc/systemd/user');
    `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`lingering() rejects when logind does not answer: PermissionDeniedError for a refusal of the bus, ProgramFailedError with no bus, and SystemdUnavailableError with no loginctl, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    const prelude = `
      import assert from 'node:assert/strict';
      import { UserManager } from '@zukhruf/systemd';
      const lingering = (env) => new UserManager({ env, clock: globalThis }).lingering();
    `;
    const refused = `
      ${prelude}
      await assert.rejects(lingering(process.env), (error) => {
        assert.equal(error.name, 'PermissionDeniedError');
        assert.equal(error.cause.name, 'ProgramFailedError');
        assert.equal(error.cause.program, 'loginctl');
        return true;
      });
    `;
    const policy = '/etc/dbus-1/system.d/refuse.conf';
    await machine.writeFiles([
      {
        path: policy,
        data: '<busconfig><policy user="runner"><deny send_destination="org.freedesktop.login1"/></policy></busconfig>',
        mode: 0o644,
      },
    ]);

    // Act and assert
    await runAsRoot(machine, 'systemctl reload dbus.service');
    await runProgram(machine, RUNNER, refused);
    await runAsRoot(
      machine,
      `rm ${policy} && systemctl reload dbus.service && chmod 0600 /run/dbus/system_bus_socket`,
    );
    await runProgram(machine, RUNNER, refused);
    await runAsRoot(machine, 'rm /run/dbus/system_bus_socket');
    await runProgram(
      machine,
      RUNNER,
      `
      ${prelude}
      await assert.rejects(lingering(process.env), { name: 'ProgramFailedError', program: 'loginctl' });
      await assert.rejects(lingering({ ...process.env, PATH: '/nowhere' }), { name: 'SystemdUnavailableError' });
    `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`lingering() reads what logind says of the user of the process, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    const ask = `
      import { UserManager } from '@zukhruf/systemd';
      const manager = new UserManager({ env: process.env, clock: globalThis });
      console.log(await manager.lingering());
    `;
    await runAsRoot(machine, 'useradd --uid 1002 other');

    // Act
    const on = await runProgram(machine, RUNNER, ask);
    const absent = await runProgram(
      machine,
      { User: 'other', Env: RUNNER.Env },
      ask,
    );
    await runAsRoot(machine, 'loginctl disable-linger runner');
    const off = await runProgram(machine, RUNNER, ask);

    // Assert
    assert.deepEqual([on, absent, off], ['true\n', 'false\n', 'false\n']);
  }),
);

void test('what a user manager cannot install does not compile', () => {
  const file = new ServiceFile({
    manager: 'system',
    name: 'a.service',
    Service: { Type: 'exec', ExecStart: ['/bin/true'], User: 'nobody' },
  });
  const dropIn = new DropInFile({
    manager: 'system',
    unit: 'a.service',
    name: 'a.conf',
    Service: { User: 'nobody' },
  });
  const swap = new DropInFile({
    manager: 'system',
    unit: 'data.swap',
    name: 'a.conf',
    Swap: { Priority: 5 },
  });
  const refused = (manager: UserManager) => [
    // @ts-expect-error The file is for a system manager.
    manager.install([file]),
    // @ts-expect-error An install needs a file.
    manager.install([]),
    // @ts-expect-error No file of a scope can be installed.
    manager.uninstall(['a.scope']),
    // @ts-expect-error The drop-in is for a system manager.
    manager.installDropIns([dropIn]),
    // @ts-expect-error A drop-in for a swap is for a system manager.
    manager.installDropIns([swap]),
    // @ts-expect-error An install needs a drop-in.
    manager.installDropIns([]),
    // @ts-expect-error systemd reads only the drop-ins that end in .conf.
    manager.uninstallDropIns([{ unit: 'a.service', name: 'a.txt' }]),
    // @ts-expect-error Only a system manager lists machines.
    manager.machines(),
  ];
  assert.equal(typeof refused, 'function');
});
