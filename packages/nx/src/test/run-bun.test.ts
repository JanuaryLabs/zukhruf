import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { delimiter, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

const pluginEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/test'));
// The script that the target test-bun runs, in `scripts/` next to the plugin.
const runner = join(
  dirname(pluginEntry),
  'scripts',
  `run-bun${extname(pluginEntry)}`,
);

const selection = ['--selection=./root.test.ts', '--selection=./src'];

// A `bun` that prints its words, one JSON array, and ends with `ending`.
const bunThatPrints = async (ending: string) => {
  const folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files: {
      bun: `#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n${ending}\n`,
    },
  });
  await chmod(join(folder.path, 'bun'), 0o755);
  return folder;
};
const withBun = (folder: string) => ({
  ...process.env,
  PATH: [folder, process.env['PATH']].join(delimiter),
});

void test.each(
  [
    ['no word', [], ['./root.test.ts', './src']],
    ['a file', ['src/a.test.ts'], ['./src/a.test.ts']],
    ['a file with ./', ['./src/a.test.ts'], ['./src/a.test.ts']],
    ['a file above it', ['../b/x.test.ts'], ['../b/x.test.ts']],
    ['an absolute file', ['/p/src/a.test.ts'], ['/p/src/a.test.ts']],
    [
      'a flag, its value and a file before another flag',
      ['--test-name-pattern', 'login', 'src/a.test.ts', '--bail'],
      ['--test-name-pattern', 'login', '--bail', './src/a.test.ts'],
    ],
    ['only a flag', ['--bail'], ['--bail', './root.test.ts', './src']],
  ] as const,
  ([claim, words, expected]) =>
    test(`the runner of test-bun with ${claim} gives bun test ${expected.join(' ')}`, async (t) => {
      await using bun = await bunThatPrints('');

      const run = await new Command(
        process.execPath,
        [runner, '--parallel', ...selection, ...words],
        { env: withBun(bun.path), clock: globalThis },
      ).run({ signal: t.signal });

      assert.equal(run.exitCode, 0, run.output);
      assert.deepEqual(JSON.parse(run.stdout), [
        'test',
        '--parallel',
        ...expected,
      ]);
    }),
);

void test.each(
  [
    ['exit code 3', 'process.exitCode = 3;', 3, undefined],
    [
      'a SIGKILL',
      "process.kill(process.pid, 'SIGKILL');",
      undefined,
      'SIGKILL',
    ],
  ] as const,
  ([claim, ending, exitCode, signal]) =>
    test(`the runner of test-bun ends with ${claim} when bun test does`, async (t) => {
      await using bun = await bunThatPrints(ending);

      const run = await new Command(process.execPath, [runner], {
        env: withBun(bun.path),
        clock: globalThis,
      }).run({ signal: t.signal });

      assert.equal(run.exitCode, exitCode, run.output);
      assert.equal(run.signal, signal, run.output);
    }),
);

// Bun writes its report of the tests to stderr.
void test('a person who runs the runner of test-bun sees what bun test writes to stderr', async (t) => {
  await using bun = await bunThatPrints("console.error('1 fail');");

  const run = await new Command(process.execPath, [runner], {
    env: withBun(bun.path),
    clock: globalThis,
  }).run({ signal: t.signal });

  assert.equal(run.stderr, '1 fail\n');
});

// This bun does what Bun 1.5.0 does with two or more test files: a worker leads
// a process group of its own, and bun ends it at a SIGTERM and not at a SIGHUP.
void test.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const, (signal) =>
  test(`a ${signal} to the runner of test-bun ends the runner by that signal, and bun test then gets a SIGTERM and ends the programs of its workers`, async (t) => {
    // The worker holds the stdout of the runner, so `lines()` ends with it.
    await using bun = await bunThatPrints(
      `const worker = require('node:child_process').spawn('sh', ['-c', 'sleep 30; echo the program ran on'], { stdio: 'inherit', detached: true });
process.on('SIGTERM', () => { process.kill(-worker.pid, 'SIGTERM'); process.exit(143); });
setInterval(() => {}, 1000);
console.log('running');`,
    );
    await using run = await new Command(process.execPath, [runner], {
      env: withBun(bun.path),
      clock: globalThis,
    }).start({ ready: { line: 'running' }, signal: t.signal });

    run.signal(signal);

    assert.deepEqual(await run.ended, { signal });
    assert.deepEqual(await Array.fromAsync(run.lines()), [
      '["test"]',
      'running',
    ]);
  }),
);
