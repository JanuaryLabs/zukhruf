import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  DISTRIBUTIONS,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './machine.ts';

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    [ROOT, RUNNER].map((login) => ({ distribution, login })),
  ),
  ({ distribution, login }) =>
    test(`each program that a test starts as ${login.User} has the umask 022, on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);

      // Act
      const command = await machine.exec({
        Cmd: ['sh', '-c', 'umask'],
        ...login,
      });
      const program = await runProgram(
        machine,
        login,
        'process.stdout.write(process.umask().toString(8));',
      );

      // Assert
      assert.deepEqual(
        { command: command.output.trim(), program },
        { command: '0022', program: '22' },
      );
    }),
);
