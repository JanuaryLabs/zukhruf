import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { TargetFile } from './target-file.ts';

void test('a target file has the name, the manager and the text of its definition', () => {
  const file = new TargetFile({
    manager: 'system',
    name: 'com.example.target',
    Install: { WantedBy: ['multi-user.target'] },
    Unit: {
      Wants: ['com.example.db.service'],
      SurviveFinalKillSignal: true,
      Description: 'Everything of com.example',
    },
  });

  assert.equal(file.name, 'com.example.target');
  assert.equal(file.manager, 'system');
  assert.equal(
    file.text,
    `[Unit]
Description=Everything of com.example
SurviveFinalKillSignal=true
Wants=com.example.db.service

[Install]
WantedBy=multi-user.target
`,
  );
});
