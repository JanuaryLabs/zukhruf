import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

import { test } from '@zukhruf/parameterized-test';

void test('importing @zukhruf/single-flight/memory loads no node:sqlite, so a host that coalesces in one process does not load SQLite', async () => {
  // Arrange: a worker has its own list of loaded modules, so what this test process loaded cannot hide the import.
  await using worker = new Worker(
    `
import { parentPort } from 'node:worker_threads';
await import(${JSON.stringify(import.meta.resolve('@zukhruf/single-flight/memory'))});
parentPort.postMessage(process.moduleLoadList.filter((loaded) => loaded.includes('sqlite')));
`,
    { eval: true },
  );

  // Act
  const loaded: unknown = (await once(worker, 'message'))[0];

  // Assert
  assert.deepEqual(loaded, []);
});
