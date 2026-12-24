import assert from 'node:assert/strict';
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { removeIf } from './found.ts';

test('a folder that becomes a link out of the root between the check and the deletion costs no outside file', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('found-');
  await using outside = await new TemporaryFiles().directory('outside-', {
    files: { 'x.txt': 'x' },
  });
  const folder = join(await realpath(root.path), 'out');
  const moved = join(root.path, 'was');
  await mkdir(folder);
  await writeFile(join(folder, 'x.txt'), 'x');

  // Act
  const removal = removeIf(join(folder, 'x.txt'), async () => {
    await rename(folder, moved);
    await symlink(outside.path, folder);
    return true;
  });

  // Assert
  await assert.rejects(removal, { code: 'ENOENT', syscall: 'unlink' });
  assert.deepEqual(await readdir(outside.path), ['x.txt']);
  assert.equal(await readFile(join(outside.path, 'x.txt'), 'utf8'), 'x');
  const held = await readdir(moved);
  assert.equal(held.length, 1);
  assert.match(held.join(), /^\.prune-/);
});
