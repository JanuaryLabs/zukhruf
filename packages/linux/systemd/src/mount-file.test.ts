import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { type MountDefinition, MountFile } from './mount-file.ts';
import type { AbsolutePath } from './names.ts';

function tmpfs(
  Where: AbsolutePath,
  keys: Partial<MountDefinition<'any'>['Mount']> = {},
) {
  return new MountFile({
    manager: 'any',
    Mount: { What: 'tmpfs', Type: 'tmpfs', ...keys, Where },
  });
}

void test('a mount file has the name of its folder, the manager and the text of its definition', () => {
  const file = new MountFile({
    manager: 'any',
    Install: { WantedBy: ['multi-user.target'] },
    Mount: {
      Where: '/mnt/my data',
      What: '/dev/disk/by-label/data',
      Type: 'ext4',
      Options: 'noatime',
      DirectoryMode: 0o700,
    },
    Unit: { Description: 'The data' },
  });

  assert.equal(file.name, 'mnt-my\\x20data.mount');
  assert.equal(file.manager, 'any');
  assert.equal(
    file.text,
    `[Unit]
Description=The data

[Mount]
DirectoryMode=0700
Options=noatime
Type=ext4
What=/dev/disk/by-label/data
Where=/mnt/my data

[Install]
WantedBy=multi-user.target
`,
  );

  const system = new MountFile({
    manager: 'system',
    Mount: { What: 'tmpfs', Where: '/mnt/a' },
  });
  assert.equal(system.manager, 'system');
});

void test('a folder that gives no name of a unit is a RangeError that names the key and not the folder', () => {
  assert.throws(() => tmpfs('/secret/../a'), {
    name: 'RangeError',
    message: 'Where of [Mount] has a ".." after a folder',
  });
});

void test('an option that only fstab(5) has is a RangeError without the value', () => {
  assert.throws(
    () =>
      tmpfs('/mnt/a', { Options: 'noatime,x-systemd.requires=secret.service' }),
    (error) =>
      error instanceof RangeError &&
      error.message.startsWith('Options of [Mount]: ') &&
      !error.message.includes('secret'),
  );
});
