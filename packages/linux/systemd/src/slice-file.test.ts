import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { SliceFile } from './slice-file.ts';

void test('a slice file has the name, the manager and the text of its definition', () => {
  const file = new SliceFile({
    manager: 'any',
    name: 'example.slice',
    Install: { WantedBy: ['default.target'] },
    Slice: {
      MemoryMax: '50%',
      ManagedOOMSwap: 'kill',
      ConcurrencyHardMax: 5,
      CPUWeight: 50,
    },
    Unit: { Description: 'Example' },
  });

  assert.equal(file.name, 'example.slice');
  assert.equal(file.manager, 'any');
  assert.equal(
    file.text,
    `[Unit]
Description=Example

[Slice]
CPUWeight=50
ConcurrencyHardMax=5
ManagedOOMSwap=kill
MemoryMax=50%

[Install]
WantedBy=default.target
`,
  );

  const system = new SliceFile({ manager: 'system', name: 'a.slice' });
  assert.equal(system.manager, 'system');
});
