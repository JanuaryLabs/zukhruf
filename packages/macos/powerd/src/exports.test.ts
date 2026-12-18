import assert from 'node:assert/strict';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

// A consumer imports the published names, so the check runs as one: a Node
// process in the package that imports them by name, not by path.
const consumer = `
import { fileURLToPath } from 'node:url';
const { PowerHelper } = await import('@zukhruf/powerd');
const { FakePowerHelper } = await import('@zukhruf/powerd/testing');
console.log(JSON.stringify({
  helper: typeof PowerHelper,
  fake: typeof FakePowerHelper,
  path: fileURLToPath(import.meta.resolve('@zukhruf/powerd/helper')),
}));
`;

test('a consumer reaches the monitor, the fake and the helper by their published names', async () => {
  const root = join(import.meta.dirname, '..');

  const { stdout } = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', consumer],
    { env: {}, clock: globalThis, cwd: root },
  ).run();

  assert.deepEqual(JSON.parse(stdout), {
    helper: 'function',
    fake: 'function',
    path: join(root, 'dist', 'helper', 'zukhruf-power-events'),
  });
});
