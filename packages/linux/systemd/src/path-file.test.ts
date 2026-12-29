import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { PathFile } from './path-file.ts';

void test('a path file has the name, the manager and the text of its definition', () => {
  const file = new PathFile({
    manager: 'any',
    name: 'com.example.inbox.path',
    Install: { WantedBy: ['paths.target'] },
    Path: {
      Unit: 'com.example.db.service',
      TriggerLimitIntervalSec: '10s',
      TriggerLimitBurst: 5,
      DirectoryNotEmpty: ['/home/me/inbox', '/home/me/outbox'],
      MakeDirectory: true,
    },
    Unit: { Description: 'The inbox' },
  });

  assert.equal(file.name, 'com.example.inbox.path');
  assert.equal(file.manager, 'any');
  assert.equal(
    file.text,
    `[Unit]
Description=The inbox

[Path]
DirectoryNotEmpty=/home/me/inbox
DirectoryNotEmpty=/home/me/outbox
MakeDirectory=true
TriggerLimitBurst=5
TriggerLimitIntervalSec=10s
Unit=com.example.db.service

[Install]
WantedBy=paths.target
`,
  );

  const system = new PathFile({
    manager: 'system',
    name: 'a.path',
    Path: { PathExists: ['/run/a'] },
  });
  assert.equal(system.manager, 'system');
});
