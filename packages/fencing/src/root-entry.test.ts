import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

import { test } from '@zukhruf/parameterized-test';

void test('importing the root of @zukhruf/fencing loads no node:sqlite, so a host that needs only a token in memory does not load SQLite', async () => {
  // Arrange: a worker has its own list of loaded modules, so what this test process loaded cannot hide the import.
  await using worker = new Worker(
    `
import { parentPort } from 'node:worker_threads';
await import(${JSON.stringify(import.meta.resolve('@zukhruf/fencing'))});
parentPort.postMessage(process.moduleLoadList.filter((loaded) => loaded.includes('sqlite')));
`,
    { eval: true },
  );

  // Act
  const message: unknown[] = await once(worker, 'message');
  const [loaded] = message;

  // Assert
  assert.deepEqual(loaded, []);
});
