import assert from 'node:assert/strict';
import { readFile, readdir, symlink } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { windowsPlugin } from '../testing/windows-plugin.ts';
import { workspace as temporaryWorkspace } from '../testing/workspace.ts';

const pluginEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/test'));

interface TestTarget {
  executor: string;
  options: { command: string; cwd: string; args?: string };
  outputs: string[];
  cache: boolean;
  inputs: (string | { runtime: string } | { env: string })[];
  dependsOn: string[];
}

// Nx and Vite linked from zukhruf, and the plugin entry in `nx.json`.
const workspace = (
  signal: AbortSignal,
  files: Record<string, string>,
  plugin: string | object = pluginEntry,
) =>
  temporaryWorkspace<TestTarget>({
    files,
    plugins: [plugin],
    links: ['nx', 'vite'],
    packages: {},
    signal,
  });

// A workspace that holds the plugin and its runners as zukhruf does: source
// files of the workspace, which no project of a test depends on.
const workspaceWithSource = async (
  signal: AbortSignal,
  files: Record<string, string>,
  options: object = {},
) => {
  const sources = await Promise.all(
    [
      'test.json',
      'src/test/plugin.ts',
      'src/test/scripts/run.ts',
      'src/test/scripts/run-bun.ts',
      'src/test/scripts/concurrent-tests.ts',
      'src/test/concurrent-node-test.ts',
      'src/test/test-file.ts',
      'src/test/documentation.ts',
      'src/project-roots.ts',
      'src/mod/mods.ts',
      'src/inputs/workspace-input.ts',
    ].map(async (path): Promise<[string, string]> => [
      `tools/nx/${path}`,
      await readFile(join(import.meta.dirname, '../..', path), 'utf8'),
    ]),
  );
  return temporaryWorkspace<TestTarget>({
    files: { ...Object.fromEntries(sources), ...files },
    plugins: [{ plugin: './tools/nx/src/test/plugin.ts', options }],
    links: [
      'nx',
      'vite',
      '@nx/devkit',
      '@zukhruf/mutex',
      '@zukhruf/pipes',
      '@zukhruf/process',
    ],
    packages: {},
    signal,
  });
};

const packageJson = (name: string, tags: string[] = []) =>
  `${JSON.stringify({ name, version: '0.0.0', nx: { tags } }, null, 2)}\n`;

const passing = (name: string) =>
  `import { test } from 'node:test';\ntest('${name}', () => {});\n`;

const reporters =
  '--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=test-results.xml';

// The script that the command runs and the state of its failed tests, written
// relative to the project root.
const runner = (workspaceRoot: string, root: string) =>
  `node "${relative(join(workspaceRoot, root), join(dirname(pluginEntry), 'scripts', `run${extname(pluginEntry)}`))}" --test --no-warnings --failed-first="${'../'.repeat(root.split('/').length)}node_modules/.cache/@zukhruf/nx/test/${root}/failed-first.json"`;

// The key of every test target (ADR 0023), with the NODE_OPTIONS that carries
// a write-test mutant (#9848).
const testInputs = [
  'default',
  '^default',
  { runtime: 'node -p process.version+process.platform+process.arch' },
  { env: 'DOCKER_CONTEXT' },
  { env: 'DOCKER_HOST' },
  { env: 'NODE_OPTIONS' },
];

const testCases = (report: string) =>
  [...report.matchAll(/<testcase name="([^"]+)"/g)].map(([, name]) => name);

test('a project that owns test files gets the test target with one glob for each top-level folder, cached and keyed by the Node version, the platform, the CPU type and the Docker engine', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson('a'),
    'packages/a/src/deep/x.test.ts': passing('x'),
    'packages/a/src/y.test.mts': passing('y'),
    'packages/a/eval/z.test.ts': passing('z'),
    'packages/a/test/helpers/helper.ts': 'export const helper = 1;\n',
    'packages/b/package.json': packageJson('b'),
    'packages/b/src/index.ts': 'export const value = 1;\n',
    'packages/a/fixtures/inner/project.json': '{ "name": "inner" }\n',
    'packages/a/fixtures/inner/src/i.test.ts': passing('i'),
  });

  const [a, b, inner] = await Promise.all(
    ['a', 'b', 'inner'].map(probe.targets),
  );

  // Nx adds `configurations` and `parallelism` to each target.
  assert.partialDeepStrictEqual(a?.['test'], {
    executor: 'nx:run-commands',
    options: {
      command: `${runner(probe.path, 'packages/a')} --test-timeout=300000 ${reporters} --selection="eval/**/*.test.ts" --selection="src/**/*.test.{mts,ts}" {args}`,
      cwd: 'packages/a',
    },
    outputs: ['{projectRoot}/test-results.xml', '{projectRoot}/test-cpu.jsonl'],
    cache: true,
    inputs: testInputs,
    dependsOn: ['^build'],
  });
  assert.equal(a?.['test']?.options.args, undefined);
  assert.equal(b?.['test'], undefined);
  assert.equal(
    inner?.['test']?.options.command,
    `${runner(probe.path, 'packages/a/fixtures/inner')} --test-timeout=300000 ${reporters} --selection="src/**/*.test.ts" {args}`,
  );
});

test('a repeat run with a seed of its own runs the tests again, and a run with the same seed replays them', async (t) => {
  await using probe = await workspace(t.signal, {
    '.gitignore': 'test-results.xml\nruns\n',
    'packages/a/package.json': packageJson('a'),
    'packages/a/src/x.test.ts':
      "import { appendFileSync } from 'node:fs';\nimport { test } from 'node:test';\ntest('x', () => appendFileSync('../../runs', 'ran\\n'));\n",
  });

  // The workspace runs one nx process at a time, in the order of the calls.
  const runs = await Promise.all(
    [1, 2, 2].map((seed) =>
      probe.nx('run', 'a:test', '--', `--test-random-seed=${seed}`),
    ),
  );

  for (const run of runs) {
    assert.equal(run.exitCode, 0, run.output);
  }
  assert.equal(await probe.read('runs'), 'ran\nran\n');
});

// init's production files (#7104).
const production = [
  'default',
  '!{projectRoot}/eslint.config.mjs',
  '!{projectRoot}/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)',
  '!{projectRoot}/tsconfig.test.json',
  '!{projectRoot}/tsconfig.spec.json',
  { env: 'NODE_ENV' },
  '!{projectRoot}/README.md',
  '!{projectRoot}/CONTEXT.md',
  '!{projectRoot}/CHANGELOG.md',
  '!{projectRoot}/docs/**',
];

void test.each(
  [
    ['its own README.md replays them', 'packages/a/README.md', 'ran\n'],
    [
      'a README.md deeper in the project, which a test can read as a fixture, runs them again',
      'packages/a/src/fixtures/README.md',
      'ran\nran\n',
    ],
    [
      "a dependency's source runs them again",
      'packages/b/src/index.ts',
      'ran\nran\n',
    ],
  ] as const,
  ([claim, edited, runs]) =>
    test(`in a workspace that defines production, an edit of ${claim}`, async (t) => {
      const files: Record<string, string> = {
        'nx.json': `${JSON.stringify({ useDaemonProcess: false, plugins: [pluginEntry], namedInputs: { production } })}\n`,
        '.gitignore': 'test-results.xml\nruns\n',
        'packages/a/package.json': `${JSON.stringify({ name: 'a', version: '0.0.0', dependencies: { b: '*' } })}\n`,
        'packages/a/src/index.ts': 'export const a = 1;\n',
        'packages/a/src/fixtures/README.md': '# fixture\n',
        'packages/a/README.md': '# a\n',
        'packages/a/CONTEXT.md': '# a\n',
        'packages/a/CHANGELOG.md': '# a\n',
        'packages/a/docs/guide.md': '# a\n',
        'packages/a/src/x.test.ts':
          "import { appendFileSync } from 'node:fs';\nimport { test } from 'node:test';\ntest('x', () => appendFileSync('../../runs', 'ran\\n'));\n",
        'packages/b/package.json': packageJson('b'),
        'packages/b/src/index.ts': 'export const b = 1;\n',
        'packages/b/src/index.test.ts': passing('b'),
        'packages/b/README.md': '# b\n',
        'packages/b/docs/guide.md': '# b\n',
      };
      await using probe = await workspace(t.signal, files);
      const first = await probe.nx('run', 'a:test');
      await probe.write(edited, `${await probe.read(edited)}An edit.\n`);

      const second = await probe.nx('run', 'a:test');

      assert.equal(first.exitCode, 0, first.output);
      assert.equal(second.exitCode, 0, second.output);
      assert.equal(await probe.read('runs'), runs);
    }),
);

test('a project whose own namedInputs define production gets the test target keyed by the production files of its dependencies, less its own documentation', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': `${JSON.stringify({ name: 'a', version: '0.0.0', nx: { namedInputs: { production: ['default'] } } })}\n`,
    'packages/a/src/x.test.ts': passing('x'),
  });

  const { test: target } = await probe.targets('a');

  assert.deepEqual(target?.inputs, [
    'default',
    '!{projectRoot}/README.md',
    '!{projectRoot}/CONTEXT.md',
    '!{projectRoot}/CHANGELOG.md',
    '!{projectRoot}/docs/**',
    '^production',
    ...testInputs.slice(2),
  ]);
});

test("in a workspace that holds the runner as its own source, around the workspace packages of the runner's package: an edit of a source file of a package that it needs at run ", async (t) => {
  const dependency = (
    name: string,
    dependencies: object,
    devDependencies: object = {},
  ) =>
    `${JSON.stringify({ name, version: '0.0.0', dependencies, devDependencies })}\n`;
  const files: Record<string, string> = {
    'tools/nx/package.json': dependency('runner', { 'dep-a': '*' }),
    'packages/dep-a/package.json': dependency(
      'dep-a',
      { 'dep-b': '*' },
      { dev: '*' },
    ),
    'packages/dev/package.json': dependency('dev', {}),
    'packages/dev/src/index.ts': 'export const value = 1;\n',
    'packages/dep-b/package.json': dependency('dep-b', {}),
    'packages/dep-b/src/index.ts': 'export const value = 1;\n',
    'packages/dep-b/src/index.test.ts': passing('value'),
    '.gitignore': 'test-results.xml\nruns\n',
    'packages/a/package.json': packageJson('a'),
    'packages/a/src/x.test.ts':
      "import { appendFileSync } from 'node:fs';\nimport { test } from 'node:test';\ntest('x', () => appendFileSync('../../runs', 'ran\\n'));\n",
  };
  await using probe = await workspaceWithSource(t.signal, files);
  // The links that npm makes for the packages of its workspaces.
  for (const name of ['dep-a', 'dep-b', 'dev']) {
    await symlink(
      join('..', 'packages', name),
      join(probe.path, 'node_modules', name),
    );
  }
  const first = await probe.nx('run', 'a:test');
  const replayed = await probe.nx('run', 'a:test');
  await probe.write(
    'packages/dep-b/src/index.ts',
    `${await probe.read('packages/dep-b/src/index.ts')}// An edit.\n`,
  );

  const after = await probe.nx('run', 'a:test');

  assert.equal(first.exitCode, 0, first.output);
  assert.equal(replayed.exitCode, 0, replayed.output);
  assert.equal(after.exitCode, 0, after.output);
  assert.equal(await probe.read('runs'), 'ran\nran\n');
});

test('a Vitest project gets no test target, and a Vite project without test does', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/vitest/package.json': packageJson('vitest'),
    'packages/vitest/vitest.config.ts': 'export default {};\n',
    'packages/vitest/src/x.test.ts': passing('x'),
    'packages/vite-test/package.json': packageJson('vite-test'),
    'packages/vite-test/vite.config.mjs': 'export default { test: {} };\n',
    'packages/vite-test/src/x.test.ts': passing('x'),
    'packages/vite-app/package.json': packageJson('vite-app'),
    'packages/vite-app/vite.config.mjs': 'export default {};\n',
    'packages/vite-app/src/x.test.ts': passing('x'),
  });

  const shown = await Promise.all(
    ['vitest', 'vite-test', 'vite-app'].map(probe.targets),
  );

  assert.deepEqual(
    shown.map((targets) => targets['test']?.options.command),
    [
      undefined,
      undefined,
      `${runner(probe.path, 'packages/vite-app')} --test-timeout=300000 ${reporters} --selection="src/**/*.test.ts" {args}`,
    ],
  );
});

test('with the option bun, a project also gets test-bun, which runs the same test files on Bun, keyed by the Node version that starts it, the Bun revision, the platform, the CPU type and the Docker engine, and its test target does not change', async (t) => {
  const files = {
    'packages/a/package.json': packageJson('a'),
    'packages/a/root.test.ts': passing('root'),
    'packages/a/src/deep/x.test.ts': passing('x'),
    'packages/a/src/y.test.mts': passing('y'),
    'packages/a/eval/z.test.ts': passing('z'),
  };
  await using plain = await workspace(t.signal, files);
  await using probe = await workspace(t.signal, files, {
    plugin: pluginEntry,
    options: { bun: true, timeout: 10_000 },
  });
  await using sameTimeout = await workspace(t.signal, files, {
    plugin: pluginEntry,
    options: { timeout: 10_000 },
  });

  const [without, withBun, withTimeout] = await Promise.all(
    [plain, probe, sameTimeout].map((each) => each.targets('a')),
  );

  const target = withBun?.['test-bun'];
  assert.partialDeepStrictEqual(target, {
    executor: 'nx:run-commands',
    options: {
      command: `node "${relative(join(probe.path, 'packages/a'), join(dirname(pluginEntry), 'scripts', `run-bun${extname(pluginEntry)}`))}" --parallel --concurrent --timeout=10000 --path-ignore-patterns="**/*{.spec,_spec,_test}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}" --path-ignore-patterns="**/*.test.{tsx,jsx,cjs}" --selection="./eval" --selection="./root.test.ts" --selection="./src" {args}`,
      cwd: 'packages/a',
    },
    cache: true,
    dependsOn: ['^build'],
  });
  assert.deepEqual(target?.inputs, [
    'default',
    '^default',
    { runtime: 'node -p process.version+process.platform+process.arch' },
    { runtime: 'bun --revision' },
    { runtime: 'bun -p process.platform+process.arch' },
    { env: 'DOCKER_CONTEXT' },
    { env: 'DOCKER_HOST' },
    { env: 'NODE_OPTIONS' },
    { env: 'BUN_OPTIONS' },
  ]);
  assert.equal(target.outputs, undefined);
  assert.equal(without?.['test-bun'], undefined);
  assert.equal(withTimeout?.['test-bun'], undefined);
  assert.notEqual(withBun?.['test'], undefined);
  assert.deepEqual(withBun?.['test'], withTimeout?.['test']);
});

// A machine without Bun skips these tests, and run-bun.test.ts holds the words
// that Bun gets.
const bunVersion = await new Command('sh', ['-c', 'bun --version'], {
  env: process.env,
  clock: globalThis,
}).run();

void test.each(
  [
    ['no word', '', ['a', 'b', 'root']],
    [
      'a file and a name pattern',
      './src/a.test.ts --test-name-pattern=a',
      ['a'],
    ],
  ] as const,
  ([claim, args, expected]) =>
    test(
      `the command of test-bun with ${claim} loads ${expected.join(', ')}, and no test file of a nested project, of dist or of a live suite`,
      {
        skip: bunVersion.exitCode === 0 ? false : 'no bun on the PATH',
      },
      async (t) => {
        // Each test file writes its name to `ran` as Bun loads it.
        const records = (name: string) =>
          `import { appendFileSync } from 'node:fs';\nimport { test } from 'node:test';\nappendFileSync(process.env.RAN, '${name}\\n');\ntest('${name}', () => {});\n`;
        await using probe = await workspace(
          t.signal,
          {
            '.gitignore': 'dist\n',
            'packages/a/package.json': packageJson('a'),
            'packages/a/root.test.ts': records('root'),
            'packages/a/src/a.test.ts': records('a'),
            'packages/a/src/b.test.ts': records('b'),
            'packages/a/src/live.network.spec.ts': records('live'),
            'packages/a/dist/src/a.test.js': records('dist'),
            'packages/a/fixtures/inner/project.json': '{ "name": "inner" }\n',
            'packages/a/fixtures/inner/src/a.test.ts': records('nested'),
          },
          { plugin: pluginEntry, options: { bun: true } },
        );
        const command = (await probe.targets('a'))['test-bun']?.options.command;
        if (command === undefined) {
          throw new Error('the project has no test-bun');
        }

        const run = await new Command(
          'sh',
          ['-c', command.replace('{args}', args)],
          {
            cwd: join(probe.path, 'packages/a'),
            env: { ...process.env, RAN: join(probe.path, 'ran') },
            clock: globalThis,
          },
        ).run({ signal: t.signal });

        assert.equal(run.exitCode, 0, run.output);
        const ran = (await probe.read('ran')).trim().split('\n');
        assert.deepEqual(ran.toSorted(), expected);
      },
    ),
);

test('the workspace root and a folder outside the workspaces get no test target', async (t) => {
  await using probe = await workspace(t.signal, {
    'project.json': '{ "name": "probe" }\n',
    'tools/x.test.ts': passing('x'),
    'tools/outside/package.json': packageJson('outside'),
    'tools/outside/x.test.ts': passing('x'),
    'packages/a/package.json': packageJson('a'),
    'packages/a/src/x.test.ts': passing('x'),
  });

  const listed = await probe.nx('show', 'projects', '--withTarget', 'test');

  assert.equal(listed.exitCode, 0, listed.output);
  assert.equal(listed.stdout.trim(), 'a');
});

test('with the paths of Node on Windows, which hold backslashes, the commands and their test globs hold forward slashes', async (t) => {
  const windows = windowsPlugin(pluginEntry);
  await using probe = await workspace(
    t.signal,
    {
      'packages/a/package.json': packageJson('a'),
      'packages/a/root.test.ts': passing('root'),
      'packages/a/src/deep/x.test.ts': passing('x'),
      ...windows.files,
    },
    { plugin: windows.plugin, options: { bun: true } },
  );

  const targets = await probe.targets('a');

  assert.equal(
    targets['test']?.options.command,
    `${runner(probe.path, 'packages/a')} --test-timeout=300000 ${reporters} --selection="*.test.ts" --selection="src/**/*.test.ts" {args}`,
  );
  assert.equal(
    targets['test-bun']?.options.command,
    `node "${relative(join(probe.path, 'packages/a'), join(dirname(pluginEntry), 'scripts', `run-bun${extname(pluginEntry)}`))}" --parallel --concurrent --timeout=300000 --path-ignore-patterns="**/*{.spec,_spec,_test}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}" --path-ignore-patterns="**/*.test.{tsx,jsx,cjs}" --selection="./root.test.ts" --selection="./src" {args}`,
  );
});

test('the timeout and flags options change the command', async (t) => {
  await using probe = await workspace(
    t.signal,
    {
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/x.test.ts': passing('x'),
    },
    {
      plugin: pluginEntry,
      options: {
        timeout: 10_000,
        flags: ['--experimental-test-module-mocks'],
      },
    },
  );

  const targets = await probe.targets('a');

  assert.equal(
    targets['test']?.options.command,
    `${runner(probe.path, 'packages/a')} --test-timeout=10000 --experimental-test-module-mocks ${reporters} --selection="src/**/*.test.ts" {args}`,
  );
});

test('the flags option --test-isolation none fails the graph: the runner owns the file limit and the tests of a file run at the same time', async (t) => {
  await using probe = await workspace(
    t.signal,
    {
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/x.test.ts': passing('x'),
    },
    { plugin: pluginEntry, options: { flags: ['--test-isolation', 'none'] } },
  );

  const shown = await probe.nx('show', 'project', 'a', '--json');

  assert.notEqual(shown.exitCode, 0, shown.output);
  assert.ok(shown.output.includes('--test-isolation'), shown.output);
  assert.match(shown.output, /ADR 0026, #6729/);
});

test('a run narrows with --args, selects by name with a CLI flag, and writes the junit report', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson('a'),
    'packages/a/src/ok.test.ts': passing('ok'),
    'packages/a/src/login.test.ts': passing('login'),
    // Outside the selection, but in Node's own default pattern: its `login`
    // test fails when it runs.
    'packages/a/test/helpers/login.ts':
      "import { test } from 'node:test';\ntest('login', () => { throw new Error('a helper ran'); });\n",
  });

  const narrowed = await probe.nx('run', 'a:test', '--args=src/ok.test.ts');
  const narrowedReport = await probe.read('packages/a/test-results.xml');
  const named = await probe.nx('run', 'a:test', '--test-name-pattern=login');
  const namedReport = await probe.read('packages/a/test-results.xml');

  assert.equal(narrowed.exitCode, 0, narrowed.output);
  assert.deepEqual(testCases(narrowedReport), ['ok']);
  // A file with no test of that name stays in the report as its own
  // test case, so the report lists the files of the selection too.
  assert.equal(named.exitCode, 0, named.output);
  assert.deepEqual(testCases(namedReport), ['login', 'src/ok.test.ts']);
  assert.doesNotMatch(namedReport, /<failure/);
});

test('a test file or a glob after -- narrows the run', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson('a'),
    'packages/a/src/ok.test.ts': passing('ok'),
    'packages/a/src/module.test.mjs': passing('module'),
    'packages/a/src/login.test.ts': passing('login'),
    // Outside the selection, but in Node's own default pattern: its `login`
    // test fails when it runs.
    'packages/a/test/helpers/login.ts':
      "import { test } from 'node:test';\ntest('login', () => { throw new Error('a helper ran'); });\n",
  });

  const file = await probe.nx('run', 'a:test', '--', 'src/ok.test.ts');
  const fileReport = await probe.read('packages/a/test-results.xml');
  const glob = await probe.nx('run', 'a:test', '--', 'src/**/login.test.ts');
  const globReport = await probe.read('packages/a/test-results.xml');
  const module = await probe.nx('run', 'a:test', '--', 'src/module.test.mjs');
  const moduleReport = await probe.read('packages/a/test-results.xml');

  assert.equal(file.exitCode, 0, file.output);
  assert.deepEqual(testCases(fileReport), ['ok']);
  assert.equal(glob.exitCode, 0, glob.output);
  assert.deepEqual(testCases(globReport), ['login']);
  assert.equal(module.exitCode, 0, module.output);
  assert.deepEqual(testCases(moduleReport), ['module']);
});

test('a red run keeps its failure for the next run of its own project, outside the files of the project', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson('a'),
    'packages/a/src/x.test.ts':
      "import { test } from 'node:test';\ntest('x', () => { throw new Error('red'); });\n",
    'packages/a/src/y.test.ts': passing('y'),
    'packages/b/package.json': packageJson('b'),
    'packages/b/src/z.test.ts': passing('z'),
  });
  // Each test process of a run prints one summary.
  const summaries = (output: string) =>
    stripVTControlCharacters(output).match(/^ℹ tests \d+$/gm)?.length;

  const red = await probe.nx('run', 'a:test');
  const files = await readdir(join(probe.path, 'packages/a'), {
    recursive: true,
  });
  const other = await probe.nx('run', 'b:test');
  await probe.write('packages/a/src/x.test.ts', passing('x'));
  const fixed = await probe.nx('run', 'a:test');

  assert.notEqual(red.exitCode, 0, red.output);
  assert.deepEqual(files.toSorted(), [
    'package.json',
    'src',
    'src/x.test.ts',
    'src/y.test.ts',
    'test-results.xml',
  ]);
  assert.equal(other.exitCode, 0, other.output);
  assert.equal(summaries(other.output), 1, other.output);
  assert.equal(fixed.exitCode, 0, fixed.output);
  assert.equal(summaries(fixed.output), 2, fixed.output);
});

void test.each(
  [
    [
      'after the file, with its value as a separate word',
      ['src/auth.test.ts', '--test-name-pattern', 'login'],
      ['login'],
    ],
    [
      'between two files',
      [
        'src/auth.test.ts',
        '--test-name-pattern=login',
        'src/ok.test.ts',
        '--test-name-pattern=ok',
      ],
      ['login', 'ok'],
    ],
  ] as const,
  ([where, words, names]) =>
    test(`a flag after -- applies to the files after -- wherever it stands: ${where}`, async (t) => {
      await using probe = await workspace(t.signal, {
        'packages/a/package.json': packageJson('a'),
        'packages/a/src/ok.test.ts': passing('ok'),
        'packages/a/src/auth.test.ts':
          "import { test } from 'node:test';\ntest('login', () => {});\ntest('logout', () => {});\n",
        // Outside the selection, but in Node's own default pattern: its `login`
        // test fails when it runs.
        'packages/a/test/helpers/login.ts':
          "import { test } from 'node:test';\ntest('login', () => { throw new Error('a helper ran'); });\n",
      });

      const run = await probe.nx('run', 'a:test', '--', ...words);
      const report = await probe.read('packages/a/test-results.xml');

      assert.equal(run.exitCode, 0, run.output);
      assert.deepEqual(testCases(report), names);
    }),
);

test('a flag alone keeps the selection: in --args, after -- with its value as a separate word, or with a value that ends like a test file', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson('a'),
    'packages/a/src/ok.test.ts': passing('ok'),
    'packages/a/src/login.test.ts': passing('login'),
    // Outside the selection, but in Node's own default pattern: its `login`
    // test fails when it runs.
    'packages/a/test/helpers/login.ts':
      "import { test } from 'node:test';\ntest('login', () => { throw new Error('a helper ran'); });\n",
  });

  const inArgs = await probe.nx(
    'run',
    'a:test',
    '--args=--test-name-pattern=login',
  );
  const inArgsReport = await probe.read('packages/a/test-results.xml');
  const separate = await probe.nx(
    'run',
    'a:test',
    '--',
    '--test-name-pattern',
    'login',
  );
  const separateReport = await probe.read('packages/a/test-results.xml');
  const fileLike = await probe.nx(
    'run',
    'a:test',
    '--',
    '--test-skip-pattern=none.test.ts',
  );
  const fileLikeReport = await probe.read('packages/a/test-results.xml');

  assert.equal(inArgs.exitCode, 0, inArgs.output);
  assert.deepEqual(testCases(inArgsReport), ['login', 'src/ok.test.ts']);
  assert.doesNotMatch(inArgsReport, /<failure/);
  assert.equal(separate.exitCode, 0, separate.output);
  assert.deepEqual(testCases(separateReport), ['login', 'src/ok.test.ts']);
  assert.doesNotMatch(separateReport, /<failure/);
  assert.equal(fileLike.exitCode, 0, fileLike.output);
  assert.deepEqual(testCases(fileLikeReport), ['login', 'ok']);
  assert.doesNotMatch(fileLikeReport, /<failure/);
});

test('a failing test fails the run', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson('a'),
    'packages/a/src/ok.test.ts': passing('ok'),
    'packages/a/src/bad.test.ts':
      "import { test } from 'node:test';\ntest('bad', () => { throw new Error('bad'); });\n",
  });

  const run = await probe.nx('run', 'a:test');
  const report = await probe.read('packages/a/test-results.xml');

  assert.notEqual(run.exitCode, 0, run.output);
  assert.match(report, /<failure/);
});
