import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { ManagerSettings } from './manager-settings.ts';
import { Manager } from './manager.ts';
import {
  DEBIAN,
  DISTRIBUTIONS,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a system manager and a user manager take each setting and give it back, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
        import assert from 'node:assert/strict';
        import { Manager, ManagerSettings } from '@zukhruf/systemd';
        const options = { env: process.env, clock: globalThis };
        for (const connection of [['--system'], ['--user', '--machine=runner@.host']]) {
          const manager = new Manager(connection, options);
          const settings = new ManagerSettings(manager);
          const facts = () => manager.show(['LogLevel', 'LogTarget', 'ServiceWatchdogs']);
          for (const level of ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'debug', 'info']) {
            await settings.setLogLevel(level);
            assert.equal(await settings.logLevel(), level);
            assert.equal((await facts()).LogLevel, level);
          }
          for (const target of ['console', 'console-prefixed', 'kmsg', 'journal-or-kmsg', 'auto', 'null', 'journal']) {
            await settings.setLogTarget(target);
            assert.equal(await settings.logTarget(), target);
            assert.equal((await facts()).LogTarget, target);
          }
          for (const [on, word] of [[false, 'no'], [true, 'yes']]) {
            await settings.setServiceWatchdogs(on);
            assert.equal(await settings.serviceWatchdogs(), on);
            assert.equal((await facts()).ServiceWatchdogs, word);
          }
        }
      `,
    );
  }),
);

void test('a user reads the settings of the system manager and cannot change them', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);

  // Act and assert
  await runProgram(
    machine,
    RUNNER,
    `
      import assert from 'node:assert/strict';
      import { Manager, ManagerSettings, PermissionDeniedError } from '@zukhruf/systemd';
      const settings = new ManagerSettings(new Manager(['--system'], { env: process.env, clock: globalThis }));
      const level = await settings.logLevel();
      await assert.rejects(settings.setLogLevel('debug'), PermissionDeniedError);
      await assert.rejects(settings.setLogTarget('null'), PermissionDeniedError);
      await assert.rejects(settings.setServiceWatchdogs(false), PermissionDeniedError);
      assert.equal(await settings.logLevel(), level);
      assert.equal(await settings.serviceWatchdogs(), true);
    `,
  );
});

void test('a word that the package does not know rejects with the name of the setting, and without the word', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('programs-', {
    files: { systemctl: '#!/bin/sh\necho surprise\n' },
  });
  await chmod(join(folder.path, 'systemctl'), 0o755);
  const settings = new ManagerSettings(
    new Manager(['--user'], { env: { PATH: folder.path }, clock: globalThis }),
  );

  // Act
  const answers = await Promise.allSettled([
    settings.logLevel(),
    settings.logTarget(),
    settings.serviceWatchdogs(),
  ]);

  // Assert
  assert.deepEqual(
    answers,
    ['log-level', 'log-target', 'service-watchdogs'].map((setting) => ({
      status: 'rejected',
      reason: new Error(`systemctl gave an unknown value for ${setting}`),
    })),
  );
  assert.doesNotMatch(
    inspect(answers, { depth: Infinity, showHidden: true }),
    /surprise/,
  );
});

void test('a word that systemd refuses, or reads as another one, does not compile', () => {
  const settings = new ManagerSettings(
    new Manager(['--user'], { env: {}, clock: globalThis }),
  );
  const refused = [
    // @ts-expect-error "\"error\" is not a valid log level."
    () => settings.setLogLevel('error'),
    // @ts-expect-error systemd takes `syslog` as `journal`
    () => settings.setLogTarget('syslog'),
    // @ts-expect-error a boolean, not the word of systemctl
    () => settings.setServiceWatchdogs('yes'),
  ];
  assert.equal(refused.length, 3);
});
