import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import { parseJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

const pluginEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/test'));
// The script that the test target runs, in `scripts/` next to the plugin.
const runner = join(
  dirname(pluginEntry),
  'scripts',
  `run${extname(pluginEntry)}`,
);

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

void test.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const, (signal) =>
  test(`a ${signal} to the runner ends a program that a test started`, async (t) => {
    await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
    await mkdir(join(folder.path, 'src'));
    // The program ends by itself after 30 s, so a run that leaves it fails and
    // leaves nothing on the machine; `ran-on` tells that end from a signal.
    await writeFile(
      join(folder.path, 'src/starts.test.mjs'),
      [
        "import { spawn } from 'node:child_process';",
        "import { test } from 'node:test';",
        "test('starts a program', async () => {",
        "  const program = spawn('sh', ['-c', 'sleep 30; echo > ran-on'], { stdio: 'ignore' });",
        '  console.log(`program ${program.pid}`);',
        '  await new Promise((resolve) => setTimeout(resolve, 60_000));',
        '});',
        '',
      ].join('\n'),
    );
    await using run = await new Command(
      process.execPath,
      [
        runner,
        '--test',
        '--test-reporter=spec',
        '--selection=src/**/*.test.mjs',
      ],
      {
        cwd: folder.path,
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
        clock: globalThis,
      },
    ).start({ ready: { line: /^program \d+$/ }, signal: t.signal });
    const program = Number(run.readyLine.slice('program '.length));

    run.signal(signal);
    await run.ended;
    await waitFor(
      () => {
        assert.throws(() => process.kill(program, 0), { code: 'ESRCH' });
      },
      { signal: t.signal },
    );

    assert.equal((await readdir(folder.path)).includes('ran-on'), false);
  }),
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
void test("two runs at once run at most os.availableParallelism() test files at the same time, and a file's wait for its permit is no test time", async (t) => {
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
  assert.ok(most <= cpus, `${most} files ran at once on ${cpus} permits`);
});

// Each file waits until as many files as the machine has permits have
// started, across both runs, so the runs pass only when that many run at
// once, however long the machine takes to start them (#7566).
void test('two runs at once run os.availableParallelism() test files at the same time', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  const cpus = availableParallelism();
  const starts = join(folder.path, 'starts');
  await writeFile(starts, '');
  for (let file = 0; file < cpus; file++) {
    await writeFile(
      join(folder.path, `src/f${file}.test.mjs`),
      waitsForAll(starts, cpus, `test('waits', waits('f${file}'));`),
    );
  }

  const runs = await Promise.all(
    [0, 1].map(() =>
      runIn(
        folder.path,
        [
          `--test-concurrency=${cpus}`,
          '--test-timeout=30000',
          '--selection=src/**/*.test.mjs',
        ],
        t.signal,
        ownMachine(folder.path),
      ),
    ),
  );

  for (const { end, lines } of runs) {
    assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
    assert.ok(lines.includes(`ℹ pass ${cpus}`), lines.join('\n'));
  }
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
          /^ℹ (?:tests|pass|fail|cancelled|skipped|todo) /.test(line),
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

// A process that outlives its tests holds its permit of the machine, so it
// fails and ends 10 s after its last test (#7597). Without that, the run waits
// for the leaked server until the test's own limit aborts it.
void test('a test file whose process stays alive after its tests fails the run, and the failure names the file and its open handle', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  await writeFile(
    join(folder.path, 'src/listens.test.mjs'),
    [
      "import { createServer } from 'node:net';",
      "import { test } from 'node:test';",
      "test('listens', () => { createServer().listen(0); });",
      '',
    ].join('\n'),
  );

  const { end, lines } = await runIn(
    folder.path,
    ['--selection=src/**/*.test.mjs'],
    t.signal,
    ownMachine(folder.path),
  );

  assert.deepEqual(end, { exitCode: 1 }, lines.join('\n'));
  assert.ok(
    lines.some((line) => line.includes('✖ src/listens.test.mjs')),
    lines.join('\n'),
  );
  assert.ok(
    lines.some((line) => line.includes('TCPServerWrap')),
    lines.join('\n'),
  );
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

// The counts of a spec summary, the last one of the run.
const lastSummary = (lines: string[]) =>
  Object.fromEntries(
    ['tests', 'pass', 'fail'].map((count) => [
      count,
      Number(
        lines.findLast((line) => line.startsWith(`ℹ ${count} `))?.split(' ')[2],
      ),
    ]),
  );

// A state of another run, of another session too, only orders the tests: a
// test that it holds as passed runs, and fails the run when it fails (#9098).
void test.each(
  [
    [
      'the failed test that still fails',
      { a: 'red' },
      { a: 'red' },
      ['a'],
      { tests: 3, pass: 2, fail: 1 },
    ],
    [
      'the failed test that still fails, beside a test that passed in the last run and breaks now',
      { a: 'red' },
      { a: 'red', b: 'red' },
      ['a'],
      { tests: 3, pass: 1, fail: 2 },
    ],
    [
      'a failed test that passes now and one that still fails',
      { a: 'red', c: 'red' },
      { c: 'red' },
      ['a', 'c'],
      { tests: 3, pass: 2, fail: 1 },
    ],
  ] as const,
  ([kind, before, after, first, summary]) =>
    test(`with --failed-first, a run after a red run runs ${kind} first, then every test that did not pass in them, and its last summary counts each test by its own result`, async (t) => {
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
      await writeFile(verdicts, JSON.stringify(before));
      await runIn(folder.path, words, t.signal);
      await writeFile(verdicts, JSON.stringify(after));
      await writeFile(ran, '');

      const { end, lines } = await runIn(folder.path, words, t.signal);

      assert.deepEqual(end, { exitCode: 1 }, lines.join('\n'));
      const order = await started(ran);
      assert.deepEqual(
        order.slice(0, first.length).toSorted(),
        first,
        lines.join('\n'),
      );
      assert.deepEqual(
        [...new Set(order)].toSorted(),
        ['a', 'b', 'c'],
        lines.join('\n'),
      );
      assert.deepEqual(lastSummary(lines), summary, lines.join('\n'));
    }),
);

void test('with --failed-first, a failed test that fails first and passes when it runs again fails the run', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  const flaky = join(folder.path, 'flaky');
  await writeFile(
    join(folder.path, 'src/one.test.mjs'),
    [
      "import { existsSync, rmSync } from 'node:fs';",
      "import { test } from 'node:test';",
      `test('flaky', () => { if (existsSync(${JSON.stringify(flaky)})) { rmSync(${JSON.stringify(flaky)}); throw new Error('flaky'); } });`,
      "test('steady', () => {});",
      '',
    ].join('\n'),
  );
  const words = [
    `--failed-first=${join(folder.path, 'state/failed-first.json')}`,
    '--selection=src/**/*.test.mjs',
  ];
  await writeFile(flaky, '');
  await runIn(folder.path, words, t.signal);
  await writeFile(flaky, '');

  const { end, lines } = await runIn(folder.path, words, t.signal);

  assert.deepEqual(end, { exitCode: 1 }, lines.join('\n'));
  assert.equal(summaries(lines), 2, lines.join('\n'));
});

void test.each(
  [
    ['SIGINT', { exitCode: 1 }],
    ['SIGTERM', { exitCode: 1 }],
    ['SIGHUP', { signal: 'SIGHUP' }],
  ] as const,
  ([signal, ended]) =>
    test(`with --failed-first, a ${signal} while the failed tests run ends the run, and no second run starts`, async (t) => {
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
      await mkdir(join(folder.path, 'src'));
      const ran = join(folder.path, 'ran');
      const armed = join(folder.path, 'armed');
      const waited = join(folder.path, 'waited');
      await writeFile(
        join(folder.path, 'src/one.test.mjs'),
        [
          "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
          "import { test } from 'node:test';",
          "test('waits', async () => {",
          `  if (!existsSync(${JSON.stringify(armed)})) throw new Error('red');`,
          `  appendFileSync(${JSON.stringify(ran)}, 'waits\\n');`,
          `  if (existsSync(${JSON.stringify(waited)})) return;`,
          `  writeFileSync(${JSON.stringify(waited)}, '');`,
          "  console.log('running');",
          '  await new Promise((resolve) => setTimeout(resolve, 60_000));',
          '});',
          `test('other', () => { appendFileSync(${JSON.stringify(ran)}, 'other\\n'); });`,
          '',
        ].join('\n'),
      );
      const words = [
        `--failed-first=${join(folder.path, 'state/failed-first.json')}`,
        '--selection=src/**/*.test.mjs',
      ];
      await runIn(folder.path, words, t.signal);
      await writeFile(armed, '');
      await writeFile(ran, '');
      await using run = await new Command(
        process.execPath,
        [runner, '--test', '--test-reporter=spec', ...words],
        {
          cwd: folder.path,
          env: { ...process.env, NODE_TEST_CONTEXT: undefined },
          clock: globalThis,
        },
      ).start({ ready: { line: 'running' }, signal: t.signal });

      run.signal(signal);
      await Array.fromAsync(run.lines());

      assert.deepEqual(await run.ended, ended);
      assert.deepEqual(await started(ran), ['waits']);
    }),
);

void test.each(
  [
    ['SIGINT', { exitCode: 1 }],
    ['SIGTERM', { exitCode: 1 }],
    ['SIGHUP', { signal: 'SIGHUP' }],
  ] as const,
  ([signal, ended]) =>
    test(`with --failed-first, a ${signal} while the other tests run after a red first part ends the runner as the second run ended`, async (t) => {
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
      await mkdir(join(folder.path, 'src'));
      const armed = join(folder.path, 'armed');
      await writeFile(
        join(folder.path, 'src/one.test.mjs'),
        [
          "import { existsSync } from 'node:fs';",
          "import { test } from 'node:test';",
          "test('broken', () => { throw new Error('broken'); });",
          "test('waits', async () => {",
          `  if (!existsSync(${JSON.stringify(armed)})) return;`,
          "  console.log('running');",
          '  await new Promise((resolve) => setTimeout(resolve, 60_000));',
          '});',
          '',
        ].join('\n'),
      );
      const words = [
        `--failed-first=${join(folder.path, 'state/failed-first.json')}`,
        '--selection=src/**/*.test.mjs',
      ];
      await runIn(folder.path, words, t.signal);
      await writeFile(armed, '');
      await using run = await new Command(
        process.execPath,
        [runner, '--test', '--test-reporter=spec', ...words],
        {
          cwd: folder.path,
          env: { ...process.env, NODE_TEST_CONTEXT: undefined },
          clock: globalThis,
        },
      ).start({ ready: { line: 'running' }, signal: t.signal });

      run.signal(signal);
      await Array.fromAsync(run.lines());

      assert.deepEqual(await run.ended, ended);
    }),
);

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
  assert.equal((await started(ran))[0], 'c', third.lines.join('\n'));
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

// The lines of test-cpu.jsonl in `folder`, ordered by file.
const cpuLines = async (folder: string) =>
  (await readFile(join(folder, 'test-cpu.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => parseJson<{ file: string; cpu: number; wall: number }>(line))
    .toSorted((a, b) => a.file.localeCompare(b.file));

// The variable that asks the runner for test-cpu.jsonl.
const cpuReport = { ZUKHRUF_TEST_CPU_REPORT: '1' };

const onlyLinux =
  process.platform === 'linux'
    ? false
    : 'the runner reads CPU time from /proc/self/stat, which only Linux has';

void test(
  'on Linux, each test file adds a line to test-cpu.jsonl with its file and CPU seconds, which count the processes its tests started',
  { skip: onlyLinux },
  async (t) => {
    await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
    await mkdir(join(folder.path, 'src'));
    // A child that spins until it has used 1 s of CPU itself, not 1 s of wall
    // time: on a loaded CI machine a child that spun for 1.5 s of wall time got
    // only 0.72 s of CPU (run 51008132687). The bound sits just under 1 s for
    // /proc/self/stat's 10 ms ticks; the test file alone takes far less.
    await writeFile(
      join(folder.path, 'src/busy.test.mjs'),
      [
        "import { spawnSync } from 'node:child_process';",
        "import { test } from 'node:test';",
        "test('busy', () => { spawnSync(process.execPath, ['-e', 'const start = process.cpuUsage(); let used; do used = process.cpuUsage(start); while (used.user + used.system < 1e6);']); });",
        '',
      ].join('\n'),
    );
    await writeFile(
      join(folder.path, 'src/idle.test.mjs'),
      "import { test } from 'node:test';\ntest('idle', () => {});\n",
    );

    const { end, lines } = await runIn(
      folder.path,
      ['--selection=src/**/*.test.mjs'],
      t.signal,
      cpuReport,
    );

    assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
    const [busy, idle, ...rest] = await cpuLines(folder.path);
    assert.equal(busy?.file, join('src', 'busy.test.mjs'));
    assert.equal(idle?.file, join('src', 'idle.test.mjs'));
    assert.deepEqual(rest, []);
    assert.ok(busy.cpu >= 0.95, String(busy.cpu));
    assert.ok(idle.cpu < busy.cpu, String(idle.cpu));
  },
);

void test(
  'on Linux, each line of test-cpu.jsonl holds the wall seconds of its file, which count the loading of its module that its suite times leave out',
  { skip: onlyLinux },
  async (t) => {
    await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
    await mkdir(join(folder.path, 'src'));
    // Each file writes the milliseconds it saw pass, from its first line to
    // the end of its test, to a file of its own: a lower bound of its wall
    // time however loaded the machine is.
    const seen = (name: string) => join(folder.path, `${name}.ms`);
    // A module that takes 300 ms to load before it declares its one quick test.
    await writeFile(
      join(folder.path, 'src/loading.test.mjs'),
      [
        "import { writeFileSync } from 'node:fs';",
        "import { test } from 'node:test';",
        "import { setTimeout as delay } from 'node:timers/promises';",
        'const start = performance.now();',
        'await delay(300);',
        `test('quick', () => { writeFileSync(${JSON.stringify(seen('loading'))}, String(performance.now() - start)); });`,
        '',
      ].join('\n'),
    );
    // A test that spins until 300 ms after its module started.
    await writeFile(
      join(folder.path, 'src/spinning.test.mjs'),
      [
        "import { writeFileSync } from 'node:fs';",
        "import { test } from 'node:test';",
        'const start = performance.now();',
        "test('spins', () => {",
        '  while (performance.now() - start < 300);',
        `  writeFileSync(${JSON.stringify(seen('spinning'))}, String(performance.now() - start));`,
        '});',
        '',
      ].join('\n'),
    );

    const { end, lines } = await runIn(
      folder.path,
      [
        '--test-reporter-destination=stdout',
        '--test-reporter=junit',
        '--test-reporter-destination=test-results.xml',
        '--selection=src/**/*.test.mjs',
      ],
      t.signal,
      cpuReport,
    );

    assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
    const [loading, spinning, ...rest] = await cpuLines(folder.path);
    assert.deepEqual(rest, []);
    const loadingSeen = Number(await readFile(seen('loading'), 'utf8')) / 1000;
    const spinningSeen =
      Number(await readFile(seen('spinning'), 'utf8')) / 1000;
    assert.equal(loading?.file, join('src', 'loading.test.mjs'));
    assert.ok(
      loading.wall >= Math.max(loadingSeen, 0.3),
      `${JSON.stringify(loading)}, ${loadingSeen} s seen`,
    );
    assert.equal(spinning?.file, join('src', 'spinning.test.mjs'));
    assert.ok(
      spinning.wall >= spinningSeen,
      `${JSON.stringify(spinning)}, ${spinningSeen} s seen`,
    );
    assert.ok(spinningSeen > 0, `${spinningSeen} s seen`);
    // The suite of the loading file leaves out the 300 ms of its loading, and
    // wall counts it: a bound that grows with the load, not a fixed one (a fixed
    // CPU bound failed on a loaded CI machine, run 51008132687).
    const report = await readFile(
      join(folder.path, 'test-results.xml'),
      'utf8',
    );
    const loadingSuite =
      /<testsuite [^>]*time="([0-9.]+)"[^>]*>\s*<testcase [^>]*loading\.test\.mjs"/.exec(
        report,
      )?.[1];
    assert.ok(
      loading.wall - Number(loadingSuite) >= 0.3,
      `${JSON.stringify(loading)}, suite ${loadingSuite ?? 'missing'} s`,
    );
  },
);

void test(
  'on Linux, with --failed-first, test-cpu.jsonl holds the lines of the last pass of a run only',
  { skip: onlyLinux },
  async (t) => {
    await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
    await mkdir(join(folder.path, 'src'));
    const ran = join(folder.path, 'ran');
    const verdicts = join(folder.path, 'verdicts.json');
    await writeFile(
      join(folder.path, 'src/one.test.mjs'),
      verdictTests(ran, verdicts, "test('a', verdict('a'));"),
    );
    await writeFile(
      join(folder.path, 'src/two.test.mjs'),
      verdictTests(ran, verdicts, "test('b', verdict('b'));"),
    );
    const words = [
      `--failed-first=${join(folder.path, 'state/failed-first.json')}`,
      '--selection=src/**/*.test.mjs',
    ];
    await writeFile(verdicts, JSON.stringify({ a: 'red' }));
    await runIn(folder.path, words, t.signal, cpuReport);
    await writeFile(verdicts, JSON.stringify({}));

    const { end, lines } = await runIn(folder.path, words, t.signal, cpuReport);

    assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
    assert.equal(summaries(lines), 2, lines.join('\n'));
    assert.deepEqual(
      (await cpuLines(folder.path)).map(({ file }) => file),
      [join('src', 'one.test.mjs'), join('src', 'two.test.mjs')],
    );
  },
);

void test('a run that does not set ZUKHRUF_TEST_CPU_REPORT writes no test-cpu.jsonl', async (t) => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
  await mkdir(join(folder.path, 'src'));
  await writeFile(
    join(folder.path, 'src/one.test.mjs'),
    "import { test } from 'node:test';\ntest('one', () => {});\n",
  );

  const { end, lines } = await runIn(
    folder.path,
    ['--selection=src/**/*.test.mjs'],
    t.signal,
    { ZUKHRUF_TEST_CPU_REPORT: undefined },
  );

  assert.deepEqual(end, { exitCode: 0 }, lines.join('\n'));
  assert.deepEqual(await readdir(folder.path), ['src']);
});
