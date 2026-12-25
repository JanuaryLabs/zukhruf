import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

/**
 * A stand-in for Windows: a preload that gives the runner that platform and a
 * node.exe before the runner loads. The test process it starts stays on this
 * system. The preload prints `handled` once each listener of the runner has
 * had a SIGINT, so a test can act after them.
 */
const windowsPreload = (nodeExe: string) =>
  `data:text/javascript,${encodeURIComponent(`
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.execPath = ${JSON.stringify(nodeExe)};
    process.on('SIGINT', () => setImmediate(() => console.log('handled')));
  `)}`;

void test('the runner on Windows does not pass SIGINT on: the test process runs to its own end, and no second run starts', async (t) => {
  // Arrange: a red run, so that the next run has a first part and a second.
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  const at = (name: string) => join(folder.path, name);
  await mkdir(at('src'));
  await symlink(process.execPath, at('node.exe'));
  await writeFile(
    at('src/one.test.mjs'),
    `import { appendFileSync, existsSync } from 'node:fs';
     import { test } from 'node:test';
     import { setTimeout as delay } from 'node:timers/promises';
     test('waits', async (t) => {
       if (!existsSync('armed')) throw new Error('red');
       console.log('running');
       while (!existsSync('released')) await delay(10, undefined, { signal: t.signal });
       appendFileSync('ran', 'waits\\n');
     });
     test('other', () => { appendFileSync('ran', 'other\\n'); });`,
  );
  const runner = new Command(
    process.execPath,
    [
      `--import=${windowsPreload(at('node.exe'))}`,
      join(import.meta.dirname, 'run.ts'),
      '--test',
      '--test-reporter=spec',
      `--failed-first=${at('state/failed-first.json')}`,
      '--selection=src/**/*.test.mjs',
    ],
    {
      cwd: folder.path,
      env: {
        ...process.env,
        // With the one of this test, the test process would run no file.
        NODE_TEST_CONTEXT: undefined,
        // The runner lends no permits then: their pipe has a Windows name.
        ZUKHRUF_TEST_PERMIT_HOLDER: String(process.pid),
      },
      clock: globalThis,
    },
  );
  const red = await runner.run({ signal: t.signal });
  assert.equal(red.exitCode, 1, red.stdout + red.stderr);
  await writeFile(at('armed'), '');
  await writeFile(at('ran'), '');

  // Act
  await using run = await runner.start({
    ready: { line: 'running' },
    signal: t.signal,
  });
  run.signal('SIGINT');
  const lines: string[] = [];
  for await (const line of run.lines()) {
    lines.push(stripVTControlCharacters(line));
    if (line === 'handled') await writeFile(at('released'), '');
  }

  // Assert
  assert.deepEqual(await run.ended, { exitCode: 0 }, lines.join('\n'));
  assert.ok(!lines.includes('Interrupted while running:'), lines.join('\n'));
  assert.equal(await readFile(at('ran'), 'utf8'), 'waits\n');
});
