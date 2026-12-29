import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { SwapFile } from './swap-file.ts';

void test('a swap file has the name of its device, the system manager and the text of its definition', () => {
  const file = new SwapFile({
    Install: { WantedBy: ['swap.target'] },
    Swap: {
      What: '/var/my swapfile',
      Priority: 5,
      Options: 'discard',
      TimeoutSec: '10s',
    },
    Unit: { Description: 'The swap' },
  });

  assert.equal(file.name, 'var-my\\x20swapfile.swap');
  assert.equal(file.manager, 'system');
  assert.equal(
    file.text,
    `[Unit]
Description=The swap

[Swap]
Options=discard
Priority=5
TimeoutSec=10s
What=/var/my swapfile

[Install]
WantedBy=swap.target
`,
  );
});
