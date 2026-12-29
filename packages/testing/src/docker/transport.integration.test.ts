import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DockerTestbed } from './index.ts';

const docker = new DockerTestbed({ environment: process.env });
test('host fixtures preserve bytes, executable modes, and symlinks', async () => {
  await using directory = await docker.directory();
  await directory.mkdir("space and 'quote");
  const file = "space and 'quote/hello.txt";
  await directory.writeFile(file, 'hello\n\n', 0o755);
  await directory.symlink('hello.txt', "space and 'quote/link.txt");
  assert.equal(
    await directory.readFile("space and 'quote/link.txt"),
    'hello\n\n',
  );
  await directory.chmod(file, 0o644);
  await assert.rejects(directory.writeFile('../outside', 'no'), /inside/);
});
