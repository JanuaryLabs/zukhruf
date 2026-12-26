import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { workspaceInput } from './workspace-input.ts';

test('a file in a folder whose name starts with two dots is source of the workspace, and the folder above is outside (#10282)', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('zukhruf-nx-');

  // Act
  const inside = workspaceInput(root.path, join(root.path, '..cache/rule.ts'));
  const above = workspaceInput(root.path, dirname(root.path));
  const beside = workspaceInput(
    root.path,
    join(dirname(root.path), 'beside/rule.ts'),
  );

  // Assert
  assert.deepEqual(inside, {
    kind: 'source',
    input: '{workspaceRoot}/..cache/rule.ts',
  });
  assert.deepEqual(above, { kind: 'outside' });
  assert.deepEqual(beside, { kind: 'outside' });
});
