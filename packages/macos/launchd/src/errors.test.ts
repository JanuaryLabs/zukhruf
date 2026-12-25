import assert from 'node:assert/strict';

import { report } from '@zukhruf/errors';
import { test } from '@zukhruf/parameterized-test';
import { ProgramNotFoundError } from '@zukhruf/process';

import { LaunchdError, LaunchdUnavailableError } from './index.ts';

void test('report says that the system is not macOS, and does not tell a person to install launchctl', () => {
  // Arrange
  const error = new LaunchdUnavailableError(
    new ProgramNotFoundError(
      '/bin/launchctl',
      '/bin/launchctl',
      'there is no file /bin/launchctl. Install it, or correct the path.',
      { cause: new Error('spawn /bin/launchctl ENOENT') },
    ),
  );

  // Act
  const reported = report(error);

  // Assert
  assert.deepEqual(reported, {
    kind: 'operational',
    message: 'launchd is not available: this system is not macOS',
  });
  assert.equal(error.name, 'LaunchdUnavailableError');
  assert.ok(error instanceof LaunchdUnavailableError);
  assert.ok(error instanceof LaunchdError);
});
