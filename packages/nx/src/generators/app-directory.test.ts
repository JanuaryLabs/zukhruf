import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { appDirectory } from './app-directory.ts';

test('the directory apps/../../backend, which leaves the workspace, is refused', () => {
  // Act and assert
  assert.throws(() => appDirectory('apps/../../backend'), {
    message:
      'The directory "apps/../../backend" is not a folder in the workspace.',
  });
});
