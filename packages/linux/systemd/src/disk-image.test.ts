import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DiskImage } from './disk-image.ts';

/** The options of a machine whose `systemctl` is this shell script. */
async function standIn(script: string) {
  await using resources = new AsyncDisposableStack();
  const folder = resources.use(
    await new TemporaryFiles().directory('disk-image-', {
      files: { systemctl: `#!/bin/sh\n${script}\n` },
    }),
  );
  await chmod(join(folder.path, 'systemctl'), 0o755);
  const owned = resources.move();
  return {
    options: { env: { PATH: folder.path }, clock: globalThis },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

void test('systemctl gets the image as one argument before the verb, with a policy', async () => {
  // Arrange
  await using machine = await standIn(String.raw`printf '%s\n' "$@"`);
  const image = new DiskImage('/srv/my image:$1%n.raw', {
    ...machine.options,
    policy: 'root=verity+signed:swap=absent',
  });

  // Act
  const stdout = await image.systemctl(['is-enabled', '--', '-.mount']);

  // Assert
  assert.deepEqual(stdout.trimEnd().split('\n'), [
    '--image=/srv/my image:$1%n.raw',
    '--image-policy=root=verity+signed:swap=absent',
    '--no-ask-password',
    '--no-pager',
    'is-enabled',
    '--',
    '-.mount',
  ]);
});
