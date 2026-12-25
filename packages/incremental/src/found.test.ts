import assert from 'node:assert/strict';
import {
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DanglingLink, removeIf } from './found.ts';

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

test(
  'a link that replaced the one that was read stays with its own bytes, also when both texts read alike as a string',
  {
    skip:
      process.platform === 'linux'
        ? false
        : 'the disk of macOS and of Windows holds no name that is not UTF-8',
  },
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('found-');
    const entry = join(await realpath(root.path), 'latest');
    const mine = Buffer.from('caf\xe9', 'latin1');
    await symlink(mine, entry);
    const found = new DanglingLink({
      entry,
      text: Buffer.from('caf\ufffd'),
      fingerprint: 'that of the target',
    });

    // Act
    const removed = await found.remove();

    // Assert
    assert.equal(removed, false);
    assert.deepEqual(await readlink(entry, { encoding: 'buffer' }), mine);
    assert.deepEqual(await readdir(root.path), ['latest']);
  },
);
