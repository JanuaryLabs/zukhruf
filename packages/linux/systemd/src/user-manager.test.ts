import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  DEBIAN,
  type Machine,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';

async function runAsRoot(machine: Machine, command: string): Promise<void> {
  const { exitCode, output } = await machine.exec({
    Cmd: ['sh', '-c', command],
    ...ROOT,
  });
  assert.equal(exitCode, 0, output);
}

void test('folder() follows the running manager, also with signs of the shell in its path', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);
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
});

void test('folder() of a manager with a SYSTEMD_UNIT_PATH of its own rejects when no entry is a folder of a user, and gives /etc/systemd/user when that is the only one', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);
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
});

void test('lingering() reads what logind says of the user of the process', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);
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
});
