import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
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

// A test file whose tests each record their start in `starts` and then wait
// until `count` tests have started, across every file of the run. Tests that
// run one at a time never reach the count, and the first stops at the run's
// --test-timeout.
const waitsForAll = (starts: string, count: number, declarations: string) =>
  [
    "import { appendFileSync, readFileSync } from 'node:fs';",
    "import { describe, it, test } from 'node:test';",
    "import { setTimeout as delay } from 'node:timers/promises';",
    'const waits = (name) => async (t) => {',
    `  appendFileSync(${JSON.stringify(starts)}, name + '\\n');`,
    `  while (readFileSync(${JSON.stringify(starts)}, 'utf8').trim().split('\\n').length < ${count}) await delay(10, undefined, { signal: t.signal });`,
    '};',
    declarations,
    '',
  ].join('\n');

// The runner run in `folder` on its test files under `src`, as the test
// target runs it. Without NODE_TEST_CONTEXT of the test that runs this one:
// with it, the test process would run no file.
const runIn = async (
  folder: string,
  words: string[],
  signal: AbortSignal,
  env: Record<string, string | undefined> = {},
) => {
  await using run = await new Command(
    process.execPath,
    [runner, '--test', '--test-reporter=spec', ...words],
    {
      cwd: folder,
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, ...env },
      clock: globalThis,
    },
  ).start({ signal });
  const lines = (await Array.fromAsync(run.lines())).map((line) =>
    stripVTControlCharacters(line),
  );
  return { end: await run.ended, lines };
};

void test('the tests of a file run at the same time: top-level tests, the tests of a describe and of a describe inside it', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  const starts = join(folder.path, 'starts');
  await writeFile(starts, '');
  await writeFile(
    join(folder.path, 'src/all.test.mjs'),
    waitsForAll(
      starts,
      4,
      [
        "test('a', waits('a'));",
        "describe('group', () => { it('d', waits('d')); describe('inner', () => { it('f', waits('f')); it('g', waits('g')); }); });",
      ].join('\n'),
    ),
  );

  const { end, lines } = await runIn(
    folder.path,
    ['--test-timeout=10000', '--selection=src/**/*.test.mjs'],
    t.signal,
  );

  assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
  assert.ok(lines.includes('ℹ pass 4'), lines.join('\n'));
});

// Each test records how many tests of its suite run as it starts, waits
// until as many as the machine has CPUs have started, and then runs 50 ms
// more, so that a suite that starts more at once records more. A suite that
// starts fewer never reaches the count and stops at the run's --test-timeout.
void test.each(
  [
    [
      'top-level tests',
      (declare: string) => `for (let i = 0; i < count; i++) ${declare}`,
    ],
    [
      'the tests of a describe with concurrency: true',
      (declare: string) =>
        `describe('group', { concurrency: true }, () => { for (let i = 0; i < count; i++) ${declare} });`,
    ],
  ] as const,
  ([title, declarations]) =>
    test(`a suite runs at most os.availableParallelism() of its tests at once, and that many: ${title}`, async (t) => {
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
      await mkdir(join(folder.path, 'src'));
      const running = join(folder.path, 'running');
      const cpus = availableParallelism();
      await writeFile(
        join(folder.path, 'src/many.test.mjs'),
        [
          "import { appendFileSync } from 'node:fs';",
          "import { describe, test } from 'node:test';",
          "import { setTimeout as delay } from 'node:timers/promises';",
          `const count = ${cpus * 2};`,
          'let started = 0;',
          'let now = 0;',
          'const counts = async (t) => {',
          '  started += 1;',
          '  now += 1;',
          `  appendFileSync(${JSON.stringify(running)}, now + '\\n');`,
          `  while (started < ${cpus}) await delay(10, undefined, { signal: t.signal });`,
          '  await delay(50, undefined, { signal: t.signal });',
          '  now -= 1;',
          '};',
          declarations('test(`t${i}`, counts);'),
          '',
        ].join('\n'),
      );

      const { end, lines } = await runIn(
        folder.path,
        ['--test-timeout=10000', '--selection=src/**/*.test.mjs'],
        t.signal,
      );

      assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
      assert.ok(lines.includes(`ℹ pass ${cpus * 2}`), lines.join('\n'));
      const counted = (await readFile(running, 'utf8'))
        .trim()
        .split('\n')
        .map(Number);
      assert.equal(Math.max(...counted), cpus, counted.join(' '));
    }),
);

// The runs of a test below share the permits of a machine of their own: the
// runner keeps them in the temporary folder, here the test's folder, and the
// test's own permit, which a nested run inherits, is not theirs.
const ownMachine = (folder: string) => ({
  TMPDIR: folder,
  ZUKHRUF_TEST_PERMIT_HOLDER: undefined,
});

// A permit that is not given back stops the runs until the test's limit.
void test("two runs at once run at most os.availableParallelism() test files at the same time, and that many, and a file's wait for its permit is no test time", async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  const cpus = availableParallelism();
  const running = join(folder.path, 'running');
  await writeFile(running, '');
  // Each run starts cpus files at once, so two runs with no limit would run
  // 2 * cpus, on any machine. Both runs have cpus + 1 files, so the last files
  // wait for two files of 1 s each: longer than the --test-timeout of 1.5 s.
  for (let file = 0; file < cpus + 1; file++) {
    await writeFile(
      join(folder.path, `src/f${file}.test.mjs`),
      [
        "import { appendFileSync } from 'node:fs';",
        "import { test } from 'node:test';",
        "import { setTimeout as delay } from 'node:timers/promises';",
        "test('holds', async () => {",
        `  appendFileSync(${JSON.stringify(running)}, \`+\${Date.now()}\\n\`);`,
        '  await delay(1000);',
        `  appendFileSync(${JSON.stringify(running)}, \`-\${Date.now()}\\n\`);`,
        '});',
        '',
      ].join('\n'),
    );
  }

  const runs = await Promise.all(
    [0, 1].map(() =>
      runIn(
        folder.path,
        [
          `--test-concurrency=${cpus}`,
          '--test-timeout=1500',
          '--selection=src/**/*.test.mjs',
        ],
        t.signal,
        ownMachine(folder.path),
      ),
    ),
  );

  for (const { end, lines } of runs) {
    assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
    assert.ok(lines.includes(`ℹ pass ${cpus + 1}`), lines.join('\n'));
  }
  // Ends sort before starts at one millisecond: a file that ended let the
  // next one start.
  const moments = (await readFile(running, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => ({
      at: Number(line.slice(1)),
      step: line[0] === '+' ? 1 : -1,
    }))
    .sort((a, b) => a.at - b.at || a.step - b.step);
  let now = 0;
  let most = 0;
  for (const { step } of moments) {
    now += step;
    most = Math.max(most, now);
  }
  assert.equal(most, cpus);
});

void test('a run that a test file starts runs on the permit of that file, also when the files of the machine hold every permit', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  await mkdir(join(folder.path, 'inner'));
  const cpus = availableParallelism();
  await writeFile(
    join(folder.path, 'inner/inner.test.mjs'),
    "import { test } from 'node:test';\ntest('inner', () => {});\n",
  );
  // cpus + 1 files in each of two runs hold every permit while each waits for
  // the run that it starts. A nested run that asks for a permit of its own
  // gets none, and its file's test times out after 20 s.
  for (let file = 0; file < cpus + 1; file++) {
    await writeFile(
      join(folder.path, `src/f${file}.test.mjs`),
      [
        "import { execFile } from 'node:child_process';",
        "import { test } from 'node:test';",
        "import { promisify } from 'node:util';",
        "test('starts a run', async (t) => {",
        `  await promisify(execFile)(process.execPath, [${JSON.stringify(runner)}, '--test', '--selection=inner/*.test.mjs'], { cwd: ${JSON.stringify(folder.path)}, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, signal: t.signal });`,
        '});',
        '',
      ].join('\n'),
    );
  }

  const runs = await Promise.all(
    [0, 1].map(() =>
      runIn(
        folder.path,
        ['--test-timeout=20000', '--selection=src/**/*.test.mjs'],
        t.signal,
        ownMachine(folder.path),
      ),
    ),
  );

  for (const { end, lines } of runs) {
    assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
    assert.ok(lines.includes(`ℹ pass ${cpus + 1}`), lines.join('\n'));
  }
});

// A permit that is not given back stops the last file until the test's
// limit.
void test('a test file whose process is killed gives its permit back, so the files after it run', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  const cpus = availableParallelism();
  // As many files as permits die holding theirs; the last file runs only on
  // a permit that a killed file gave back.
  for (let file = 0; file < cpus; file++) {
    await writeFile(
      join(folder.path, `src/killed${file}.test.mjs`),
      "import { test } from 'node:test';\ntest('dies', () => { process.kill(process.pid, 'SIGKILL'); });\n",
    );
  }
  await writeFile(
    join(folder.path, 'src/last.test.mjs'),
    "import { test } from 'node:test';\ntest('last', () => {});\n",
  );

  const { lines } = await runIn(
    folder.path,
    ['--test-timeout=20000', '--selection=src/**/*.test.mjs'],
    t.signal,
    ownMachine(folder.path),
  );

  assert.ok(
    lines.some((line) => /^\s*✔ last \(/.test(line)),
    lines.join('\n'),
  );
});

void test.each(
  [
    ['beta', ['beta', 'beta two']],
    ['^group gamma$', ['gamma']],
  ] as const,
  ([pattern, selected]) =>
    test(`--test-name-pattern=${pattern} selects the tests that it selects with no concurrency`, async (t) => {
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
      await mkdir(join(folder.path, 'src'));
      await writeFile(
        join(folder.path, 'src/names.test.mjs'),
        [
          "import { describe, test } from 'node:test';",
          "test('alpha', () => {}); test('beta', () => {});",
          "describe('group', () => { test('gamma', () => {}); test('beta two', () => {}); });",
          '',
        ].join('\n'),
      );

      const { end, lines } = await runIn(
        folder.path,
        [`--test-name-pattern=${pattern}`, '--selection=src/**/*.test.mjs'],
        t.signal,
      );

      assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
      // The spec reporter marks a suite as passed too, so only test names count.
      assert.deepEqual(
        lines
          .flatMap((line) => /^\s*✔ (\S.*) \(/.exec(line)?.slice(1) ?? [])
          .filter((name) =>
            ['alpha', 'beta', 'gamma', 'beta two'].includes(name),
          ),
        selected,
        lines.join('\n'),
      );
    }),
);

// Node itself, with no runner, is the oracle for what each modifier counts.
// The run with --test-only has no expectFailure test: Node fails a suite whose
// expectFailure test --test-only filters out (v26.13.1), and under the runner
// every top-level test is in a suite.
void test.each(
  [
    ['without --test-only', [], true],
    ['with --test-only', ['--test-only'], false],
  ] as const,
  ([title, only, expectFailure]) =>
    test(`skip, todo, only and expectFailure count as they count with no concurrency, ${title}`, async (t) => {
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
      await mkdir(join(folder.path, 'src'));
      await writeFile(
        join(folder.path, 'src/modifiers.test.mjs'),
        [
          "import { describe, it, only, skip, test, todo } from 'node:test';",
          "test('plain', () => {});",
          "test.only('marked only', () => {});",
          "only('only export', () => {});",
          "describe('group', () => { it.only('nested only', () => {}); it('nested plain', () => {}); });",
          "test.skip('skipped', () => { throw new Error('ran'); });",
          "skip('skip export');",
          "describe.skip('skipped group', () => { it('in', () => { throw new Error('ran'); }); });",
          "test.todo('todo failing', () => { throw new Error('todo'); });",
          "todo('todo export');",
          ...(expectFailure
            ? [
                "test.expectFailure('expected failure', () => { throw new Error('expected'); });",
              ]
            : []),
          '',
        ].join('\n'),
      );
      const counts = (lines: string[]) =>
        lines.filter((line) =>
          /^ℹ (tests|pass|fail|cancelled|skipped|todo) /.test(line),
        );
      await using plain = await new Command(
        process.execPath,
        ['--test', '--test-reporter=spec', ...only, 'src/modifiers.test.mjs'],
        {
          cwd: folder.path,
          env: { ...process.env, NODE_TEST_CONTEXT: undefined },
          clock: globalThis,
        },
      ).start({ signal: t.signal });
      const expected = counts(
        (await Array.fromAsync(plain.lines())).map((line) =>
          stripVTControlCharacters(line),
        ),
      );

      const { end, lines } = await runIn(
        folder.path,
        [...only, '--selection=src/**/*.test.mjs'],
        t.signal,
      );

      assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
      assert.deepEqual(counts(lines), expected, lines.join('\n'));
    }),
);

void test('a failing test fails the run with exit code 1, and the failure names the line of the test file', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  await writeFile(
    join(folder.path, 'src/bad.test.mjs'),
    [
      "import { test } from 'node:test';",
      "test('ok', () => {});",
      "test('bad', () => { throw new Error('bad'); });",
      '',
    ].join('\n'),
  );

  const { end, lines } = await runIn(
    folder.path,
    ['--selection=src/**/*.test.mjs'],
    t.signal,
  );

  assert.deepEqual(end, { exitCode: 1 }, lines.join('\n'));
  assert.ok(lines.includes('test at src/bad.test.mjs:3:1'), lines.join('\n'));
});

// A test file whose tests each write their name to `ran` as they start, and
// fail while `verdicts` holds "red" for their name.
const verdictTests = (ran: string, verdicts: string, declarations: string) =>
  [
    "import { appendFileSync, readFileSync } from 'node:fs';",
    "import { describe, test } from 'node:test';",
    'const verdict = (name) => () => {',
    `  appendFileSync(${JSON.stringify(ran)}, name + '\\n');`,
    `  if (JSON.parse(readFileSync(${JSON.stringify(verdicts)}, 'utf8'))[name] === 'red') throw new Error(name + ' is red');`,
    '};',
    declarations,
    '',
  ].join('\n');

const started = async (ran: string) =>
  (await readFile(ran, 'utf8')).split('\n').filter(Boolean);

// Each test process of a run prints one summary.
const summaries = (lines: string[]) =>
  lines.filter((line) => line.startsWith('ℹ tests ')).length;

void test.each(
  [
    [
      'top-level tests, which the runner puts in one suite',
      (tests: string) => tests,
    ],
    [
      'the tests of a describe',
      (tests: string) => `describe('group', () => { ${tests} });`,
    ],
  ] as const,
  ([shape, declare]) =>
    test(`with --failed-first, a test that breaks beside a test that the run fixes fails the run: ${shape}`, async (t) => {
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
      await mkdir(join(folder.path, 'src'));
      const ran = join(folder.path, 'ran');
      const verdicts = join(folder.path, 'verdicts.json');
      await writeFile(
        join(folder.path, 'src/pair.test.mjs'),
        verdictTests(
          ran,
          verdicts,
          declare(
            "test('fixed', verdict('fixed')); test('broken', verdict('broken'));",
          ),
        ),
      );
      const words = [
        `--failed-first=${join(folder.path, 'state/failed-first.json')}`,
        '--selection=src/**/*.test.mjs',
      ];
      await writeFile(verdicts, JSON.stringify({ fixed: 'red' }));
      const red = await runIn(folder.path, words, t.signal);
      await writeFile(verdicts, JSON.stringify({ broken: 'red' }));
      await writeFile(ran, '');

      const { end, lines } = await runIn(folder.path, words, t.signal);

      assert.deepEqual(red.end, { exitCode: 1 }, red.lines.join('\n'));
      assert.deepEqual(end, { exitCode: 1 }, lines.join('\n'));
      assert.deepEqual(
        (await started(ran)).toSorted(),
        ['broken', 'fixed'],
        lines.join('\n'),
      );
    }),
);

void test('with --failed-first, a run after a red run runs only the tests that did not pass, and a red run keeps the ones it fixed for the next run', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  const ran = join(folder.path, 'ran');
  const verdicts = join(folder.path, 'verdicts.json');
  await writeFile(
    join(folder.path, 'src/one.test.mjs'),
    verdictTests(
      ran,
      verdicts,
      "test('a', verdict('a')); test('b', verdict('b'));",
    ),
  );
  await writeFile(
    join(folder.path, 'src/two.test.mjs'),
    verdictTests(ran, verdicts, "test('c', verdict('c'));"),
  );
  const words = [
    `--failed-first=${join(folder.path, 'state/failed-first.json')}`,
    '--selection=src/**/*.test.mjs',
  ];
  await writeFile(verdicts, JSON.stringify({ a: 'red', c: 'red' }));
  const first = await runIn(folder.path, words, t.signal);
  await writeFile(ran, '');
  const second = await runIn(folder.path, words, t.signal);
  const secondStarted = await started(ran);
  await writeFile(verdicts, JSON.stringify({ c: 'red' }));
  await writeFile(ran, '');
  const third = await runIn(folder.path, words, t.signal);
  const thirdStarted = await started(ran);
  await writeFile(ran, '');

  const fourth = await runIn(folder.path, words, t.signal);

  assert.deepEqual(first.end, { exitCode: 1 }, first.lines.join('\n'));
  assert.deepEqual(second.end, { exitCode: 1 }, second.lines.join('\n'));
  assert.deepEqual(
    secondStarted.toSorted(),
    ['a', 'c'],
    second.lines.join('\n'),
  );
  assert.deepEqual(third.end, { exitCode: 1 }, third.lines.join('\n'));
  assert.deepEqual(thirdStarted.toSorted(), ['a', 'c'], third.lines.join('\n'));
  assert.deepEqual(fourth.end, { exitCode: 1 }, fourth.lines.join('\n'));
  assert.deepEqual(await started(ran), ['c'], fourth.lines.join('\n'));
  assert.equal(summaries(fourth.lines), 1, fourth.lines.join('\n'));
});

void test('with --failed-first, a run after a red run whose failed test passes now runs it first and then every other test once, and passes', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  const ran = join(folder.path, 'ran');
  const verdicts = join(folder.path, 'verdicts.json');
  await writeFile(
    join(folder.path, 'src/one.test.mjs'),
    verdictTests(
      ran,
      verdicts,
      "test('a', verdict('a')); test('b', verdict('b'));",
    ),
  );
  await writeFile(
    join(folder.path, 'src/two.test.mjs'),
    verdictTests(ran, verdicts, "test('c', verdict('c'));"),
  );
  const words = [
    `--failed-first=${join(folder.path, 'state/failed-first.json')}`,
    '--selection=src/**/*.test.mjs',
  ];
  await writeFile(verdicts, JSON.stringify({ a: 'red' }));
  await runIn(folder.path, words, t.signal);
  await writeFile(verdicts, JSON.stringify({}));
  await writeFile(ran, '');

  const { end, lines } = await runIn(folder.path, words, t.signal);

  assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
  const order = await started(ran);
  assert.equal(order[0], 'a', lines.join('\n'));
  assert.deepEqual(order.toSorted(), ['a', 'b', 'c'], lines.join('\n'));
  assert.equal(summaries(lines), 2, lines.join('\n'));
});

void test('with --failed-first, a test that fails after the failed tests pass runs first in the next run', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  const ran = join(folder.path, 'ran');
  const verdicts = join(folder.path, 'verdicts.json');
  await writeFile(
    join(folder.path, 'src/one.test.mjs'),
    verdictTests(
      ran,
      verdicts,
      "test('a', verdict('a')); test('b', verdict('b'));",
    ),
  );
  await writeFile(
    join(folder.path, 'src/two.test.mjs'),
    verdictTests(ran, verdicts, "test('c', verdict('c'));"),
  );
  const words = [
    `--failed-first=${join(folder.path, 'state/failed-first.json')}`,
    '--selection=src/**/*.test.mjs',
  ];
  await writeFile(verdicts, JSON.stringify({ a: 'red' }));
  await runIn(folder.path, words, t.signal);
  await writeFile(verdicts, JSON.stringify({ c: 'red' }));
  const second = await runIn(folder.path, words, t.signal);
  await writeFile(ran, '');

  const third = await runIn(folder.path, words, t.signal);

  assert.deepEqual(second.end, { exitCode: 1 }, second.lines.join('\n'));
  assert.deepEqual(third.end, { exitCode: 1 }, third.lines.join('\n'));
  assert.deepEqual(await started(ran), ['c'], third.lines.join('\n'));
});

void test('with --failed-first, the run after a green run is one run of every test', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  const ran = join(folder.path, 'ran');
  const verdicts = join(folder.path, 'verdicts.json');
  await writeFile(
    join(folder.path, 'src/one.test.mjs'),
    verdictTests(
      ran,
      verdicts,
      "test('a', verdict('a')); test('b', verdict('b'));",
    ),
  );
  await writeFile(
    join(folder.path, 'src/two.test.mjs'),
    verdictTests(ran, verdicts, "test('c', verdict('c'));"),
  );
  const words = [
    `--failed-first=${join(folder.path, 'state/failed-first.json')}`,
    '--selection=src/**/*.test.mjs',
  ];
  await writeFile(verdicts, JSON.stringify({ a: 'red' }));
  await runIn(folder.path, words, t.signal);
  await writeFile(verdicts, JSON.stringify({}));
  const green = await runIn(folder.path, words, t.signal);
  await writeFile(ran, '');

  const { end, lines } = await runIn(folder.path, words, t.signal);

  assert.deepEqual(green.end, { exitCode: 0 }, green.lines.join('\n'));
  assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
  assert.deepEqual((await started(ran)).toSorted(), ['a', 'b', 'c']);
  assert.equal(summaries(lines), 1, lines.join('\n'));
});

void test.each(
  [
    ['text that is not JSON', 'not json'],
    ['JSON that is not a list of attempts', '{ "a": 1 }'],
    ['an attempt whose entries are not passes', '[{ "x.test.mjs:1:1": 1 }]'],
    [
      'an entry with no list of children',
      '[{ "x.test.mjs:1:1": { "passed_on_attempt": 0 } }]',
    ],
    [
      'an entry whose attempt is not a number',
      '[{ "x.test.mjs:1:1": { "passed_on_attempt": "0", "children": [] } }]',
    ],
  ] as const,
  ([kind, content]) =>
    test(`with --failed-first, a state file of ${kind} counts as no state: the run runs every test once`, async (t) => {
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
      await mkdir(join(folder.path, 'src'));
      await mkdir(join(folder.path, 'state'));
      const ran = join(folder.path, 'ran');
      const verdicts = join(folder.path, 'verdicts.json');
      await writeFile(
        join(folder.path, 'src/one.test.mjs'),
        verdictTests(
          ran,
          verdicts,
          "test('a', verdict('a')); test('b', verdict('b'));",
        ),
      );
      await writeFile(verdicts, JSON.stringify({}));
      const state = join(folder.path, 'state/failed-first.json');
      await writeFile(state, content);

      const { end, lines } = await runIn(
        folder.path,
        [`--failed-first=${state}`, '--selection=src/**/*.test.mjs'],
        t.signal,
      );

      assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
      assert.deepEqual((await started(ran)).toSorted(), ['a', 'b']);
      assert.equal(summaries(lines), 1, lines.join('\n'));
    }),
);

void test.each(
  [['--test-randomize'], ['--test-random-seed=42']] as const,
  ([random]) =>
    test(`with --failed-first, a run with ${random} runs every test once, and the run after it still starts with the tests that failed`, async (t) => {
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
      await mkdir(join(folder.path, 'src'));
      const ran = join(folder.path, 'ran');
      const verdicts = join(folder.path, 'verdicts.json');
      await writeFile(
        join(folder.path, 'src/one.test.mjs'),
        verdictTests(
          ran,
          verdicts,
          "test('a', verdict('a')); test('b', verdict('b'));",
        ),
      );
      const words = [
        `--failed-first=${join(folder.path, 'state/failed-first.json')}`,
        '--selection=src/**/*.test.mjs',
      ];
      await writeFile(verdicts, JSON.stringify({ a: 'red' }));
      await runIn(folder.path, words, t.signal);
      await writeFile(verdicts, JSON.stringify({}));
      await writeFile(ran, '');

      const randomized = await runIn(folder.path, [random, ...words], t.signal);
      const randomizedStarted = await started(ran);
      await writeFile(ran, '');
      const next = await runIn(folder.path, words, t.signal);

      assert.deepEqual(
        randomized.end,
        { exitCode: 0 },
        randomized.lines.join('\n'),
      );
      assert.deepEqual(randomizedStarted.toSorted(), ['a', 'b']);
      assert.equal(summaries(randomized.lines), 1, randomized.lines.join('\n'));
      assert.deepEqual(next.end, { exitCode: 0 }, next.lines.join('\n'));
      assert.equal((await started(ran))[0], 'a', next.lines.join('\n'));
      assert.equal(summaries(next.lines), 2, next.lines.join('\n'));
    }),
);

void test.each(
  [
    ['--test-rerun-failures=<file>', ['--test-rerun-failures=state.json']],
    ['--test-rerun-failures <file>', ['--test-rerun-failures', 'state.json']],
  ] as const,
  ([form, words]) =>
    test(`${form} from the caller ends the run with exit code 2 before any test runs, and names --failed-first`, async (t) => {
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
      await mkdir(join(folder.path, 'src'));
      const ran = join(folder.path, 'ran');
      const verdicts = join(folder.path, 'verdicts.json');
      await writeFile(
        join(folder.path, 'src/one.test.mjs'),
        verdictTests(ran, verdicts, "test('a', verdict('a'));"),
      );
      await writeFile(verdicts, JSON.stringify({}));
      await writeFile(ran, '');

      await using run = await new Command(
        process.execPath,
        [runner, '--test', ...words, '--selection=src/**/*.test.mjs'],
        {
          cwd: folder.path,
          env: { ...process.env, NODE_TEST_CONTEXT: undefined },
          clock: globalThis,
        },
      ).start({ signal: t.signal });
      await Array.fromAsync(run.lines());

      assert.deepEqual(await run.ended, { exitCode: 2 });
      assert.match(run.stderrTail(), /--failed-first=<file>/);
      assert.deepEqual(await started(ran), []);
    }),
);
