import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { AutomountFile } from './automount-file.ts';

void test('an automount file has the name of its folder, the system manager and the text of its definition', () => {
  const file = new AutomountFile({
    Install: { WantedBy: ['multi-user.target'] },
    Automount: {
      Where: '/mnt/my data',
      TimeoutIdleSec: '10min',
      ExtraOptions: 'strictexpire',
      DirectoryMode: 0o700,
    },
    Unit: { Description: 'The data' },
  });

  assert.equal(file.name, 'mnt-my\\x20data.automount');
  assert.equal(file.manager, 'system');
  assert.equal(
    file.text,
    `[Unit]
Description=The data

[Automount]
DirectoryMode=0700
ExtraOptions=strictexpire
TimeoutIdleSec=10min
Where=/mnt/my data

[Install]
WantedBy=multi-user.target
`,
  );
});
