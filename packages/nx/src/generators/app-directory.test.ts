import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { appDirectory } from './app-directory.ts';

test('a directory whose first name starts with two dots is a folder in the workspace (#10282)', () => {
  // Act
  const directory = appDirectory('..apps/backend');

  // Assert
  assert.deepEqual(directory, {
    projectRoot: '..apps/backend',
    name: 'backend',
    rootOffset: '../../',
  });
});

void test.each(['..', '../backend', 'apps/../../backend'], (directory) =>
  test(`the directory ${directory}, which leaves the workspace, is refused`, () => {
    // Act and assert
    assert.throws(() => appDirectory(directory), {
      message: `The directory ${JSON.stringify(directory)} is not a folder in the workspace.`,
    });
  }),
);
