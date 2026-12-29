import { test } from '@zukhruf/parameterized-test';

import { DEBIAN, ROOT, runProgram, startMachine } from './testing/machine.ts';

void test('a system manager and a user manager take each setting and give it back', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);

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
});
