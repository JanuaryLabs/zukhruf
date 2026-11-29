import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

const pluginEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/test'));
// The script that the test target runs, next to the plugin.
const runner = join(dirname(pluginEntry), `run${extname(pluginEntry)}`);

// The test process of Node 26 ends with exit code 1 at SIGINT and SIGTERM,
// after it printed which tests it interrupted, and SIGHUP kills it (probed
// 2026-11-28).
void test.each(
  [
    ['SIGINT', { exitCode: 1 }, true],
    ['SIGTERM', { exitCode: 1 }, true],
    ['SIGHUP', { signal: 'SIGHUP' }, false],
  ] as const,
  ([signal, end, interrupted]) =>
    test(`a ${signal} to the runner reaches the test process, and the runner ends as that process ended`, async (t) => {
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
      await mkdir(join(folder.path, 'src'));
      await writeFile(
        join(folder.path, 'src/waits.test.mjs'),
        "import { test } from 'node:test';\ntest('waits', async () => { console.log('running'); await new Promise((resolve) => setTimeout(resolve, 60_000)); });\n",
      );
      await using run = await new Command(
        process.execPath,
        [
          runner,
          '--test',
          '--test-reporter=spec',
          '--selection=src/**/*.test.mjs',
        ],
        // Without NODE_TEST_CONTEXT of the test that runs this one: with it,
        // the test process would run no file.
        {
          cwd: folder.path,
          env: { ...process.env, NODE_TEST_CONTEXT: undefined },
          clock: globalThis,
        },
      ).start({ ready: { line: 'running' }, signal: t.signal });

      run.signal(signal);
      // The spec reporter colours its lines when the environment has FORCE_COLOR.
      const lines = (await Array.fromAsync(run.lines())).map((line) =>
        stripVTControlCharacters(line),
      );

      assert.deepEqual(await run.ended, end);
      assert.equal(
        lines.includes('Interrupted while running:'),
        interrupted,
        lines.join('\n'),
      );
    }),
);

// Red until a Node release ships nodejs/node#67160. A write to a pipe is
// asynchronous on POSIX (doc/api/process.md, "A note on process I/O").
void test(
  'under --test-force-exit, every case of a file reaches the runner, also when the runner reads late while the file ends',
  {
    todo: '#6195: nodejs/node#67149, fixed on main by #67160, in no v26 release yet',
  },
  async (t) => {
    // Arrange: one suite runs its cases together. node:test reports them in
    // order, so all wait for the slow first case and go out in one burst
    // as the file ends. The first case stops the test process (its parent)
    // for one second, as a loaded machine delays it. The pipe fills, and the
    // rest of the burst waits in the file's stdout queue.
    await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
    await mkdir(join(folder.path, 'src'));
    await writeFile(
      join(folder.path, 'src/burst.test.mjs'),
      [
        "import { spawn } from 'node:child_process';",
        "import { describe, test } from 'node:test';",
        "import { setTimeout as delay } from 'node:timers/promises';",
        "describe('burst', { concurrency: true }, () => {",
        "  test('the slow first case', async () => {",
        '    await delay(200);',
        "    spawn('/bin/sh', ['-c', `sleep 1; kill -CONT ${process.ppid}`], { detached: true, stdio: 'ignore' }).unref();",
        "    process.kill(process.ppid, 'SIGSTOP');",
        '  });',
        "  for (let i = 0; i < 100; i++) test(`case ${i} ${'n'.repeat(200)}`, () => {});",
        '});',
        '',
      ].join('\n'),
    );

    // Act: the flags of a test:docker project (ADR 0005).
    await using run = await new Command(
      process.execPath,
      [
        runner,
        '--test',
        '--test-force-exit',
        '--test-reporter=spec',
        '--selection=src/**/*.test.mjs',
      ],
      {
        cwd: folder.path,
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
        clock: globalThis,
      },
    ).start({ signal: t.signal });
    const lines = (await Array.fromAsync(run.lines())).map((line) =>
      stripVTControlCharacters(line),
    );

    // Assert: the slow case and its 100 neighbours, each reported.
    assert.deepEqual(await run.ended, { exitCode: 0 });
    assert.equal(
      lines.filter((line) => /✔ (case \d+|the slow first case)/.test(line))
        .length,
      101,
      lines.join('\n'),
    );
  },
);
