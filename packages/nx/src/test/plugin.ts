import { createRequire } from 'node:module';
import { basename, dirname, extname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  type CreateNodes,
  type TargetConfiguration,
  createNodesFromFiles,
  normalizePath,
} from '@nx/devkit';
import { getNamedInputs } from '@nx/devkit/internal';

import test from '../../test.json' with { type: 'json' };
import { scriptInputs } from '../inputs/workspace-input.ts';
import { modFiles, mods } from '../mod/mods.ts';
import { nearestRoot, projectRootFiles } from '../project-roots.ts';
import { documentation } from './documentation.ts';
import { testFile } from './test-file.ts';

export interface TestOptions {
  timeout?: number;
  flags?: string[];
  /** Also gives each project `test-bun`, its tests on Bun (ADR 0038). */
  bun?: boolean;
}

const viteConfig = new RegExp(test.viteConfig);
const vitestConfig = new RegExp(test.vitestConfig);
// The script of the test target ships in `scripts/` beside this file: `.ts` in
// the source that zukhruf runs, `.js` in the build that npm installs. The
// source script imports the packages of zukhruf by their source, so a test
// needs no build of them; the test process it starts resolves packages as
// before.
const run = join(
  import.meta.dirname,
  'scripts',
  `run${extname(import.meta.filename)}`,
);
const runBun = join(dirname(run), `run-bun${extname(run)}`);
const node =
  extname(run) === '.ts' ? 'node --conditions=@zukhruf/source' : 'node';

// A test result holds only for the machine and the Docker engine that ran it
// (ADR 0023): Nx hashes neither the Node version, the platform nor the CPU
// type by default, so a cache would serve a macOS pass to a Linux run.
const dockerEngine: TargetConfiguration['inputs'] = [
  { env: 'DOCKER_CONTEXT' },
  { env: 'DOCKER_HOST' },
];
const nodeRuntime = {
  runtime: 'node -p process.version+process.platform+process.arch',
};
const machine: TargetConfiguration['inputs'] = [nodeRuntime, ...dockerEngine];
// `bun --revision` names neither the platform nor the CPU type.
// Node starts `bun test` (ADR 0041), so its version is in the key too.
const bunMachine: TargetConfiguration['inputs'] = [
  nodeRuntime,
  { runtime: 'bun --revision' },
  { runtime: 'bun -p process.platform+process.arch' },
  ...dockerEngine,
];
// NODE_OPTIONS reaches every Node process of a run, so it changes what the run
// proves: write-test's mutate.mjs carries each mutant in it alone, as
// `--import=<hook>?mutant=<spec file>` with a spec file of its own, and a
// mutant run of unchanged files must not replay the cached green run (#9848).
const instrumentation: TargetConfiguration['inputs'] = [
  { env: 'NODE_OPTIONS' },
];
// BUN_OPTIONS reaches every Bun process of a run, as NODE_OPTIONS does on Node.
const bunInstrumentation: TargetConfiguration['inputs'] = [
  { env: 'BUN_OPTIONS' },
];
// The files that `bun test` takes from a folder and `testFile` does not: a
// `*.network.spec.ts` beside the tests would call a live service.
const notTestFiles = [
  '**/*{.spec,_spec,_test}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  '**/*.test.{tsx,jsx,cjs}',
];
// The rule of @nx/vitest and @nx/jest: a workspace that defines `production`
// keys a test by the production files of its dependencies, so no edit of a
// dependency's tests or documentation reruns it, and no edit of its own
// documentation either. Without it, `^production` would stop Nx with "Input
// 'production' is not defined".
const fileInputs = (namedInputs: Record<string, unknown>) =>
  'production' in namedInputs
    ? ['default', ...documentation, '^production']
    : ['default', '^default'];

// The files that a test target runs to run its tests: the runner's own files
// and the packages that its package needs at run time, which the runner loads
// by their source in a workspace that holds them as its own source, as zukhruf
// holds this package and @zukhruf/process. No project of a test depends on
// them, so they join the key of each test target.
const runnerFiles = [
  run,
  ...['scripts/concurrent-tests', 'concurrent-node-test', 'test-file'].map(
    (name) =>
      join(import.meta.dirname, `${name}${extname(import.meta.filename)}`),
  ),
  join(import.meta.dirname, '..', '..', 'test.json'),
] as const;
const bunRunnerFiles = [
  runBun,
  join(import.meta.dirname, `test-file${extname(import.meta.filename)}`),
  join(import.meta.dirname, '..', '..', 'test.json'),
] as const;

/**
 * Gives the `test` target, a `node --test` run, to each project root that
 * owns test files and is not a Vitest project (ADR 0004), cached and keyed by
 * the Node version, the platform, the CPU type, the Docker engine (ADR 0023)
 * and NODE_OPTIONS. A repeat of a run varies an input instead of skipping the
 * cache: `-- --test-random-seed=<n>`, which Nx hashes with the other args.
 * Every project gets the same command: a Docker test needs no tag, no
 * global setup and no `--test-force-exit`, because a test process of
 * `@testrig/containers` owns what it creates and exits by itself (ADR 0005). Its
 * runner owns how many files start at once (Node's default in each run, and at
 * most os.availableParallelism() test files at once on the machine, ADR 0030)
 * and runs the tests of a file at the same time, so `flags` takes no
 * `--test-concurrency` and no `--test-isolation=none` (ADR 0026). With the
 * option `bun`, each of these projects also gets `test-bun`, the same test
 * files on `bun test` (ADR 0038), and a file after `--` narrows it too (ADR
 * 0041).
 */
export const createNodes: CreateNodes<TestOptions> = [
  `{package.json,**/package.json,project.json,**/project.json,**/*.test.{ts,mts,cts,js,mjs},**/{vite,vitest}.config.{js,ts,mjs,mts,cjs,cts},${modFiles}}`,
  async (files, options, context) => {
    // The defaults of ADR 0004: the timeout of test.json, 300 s, is the sum of
    // the readiness bounds of the @testrig databases that one test can pay in a row
    // (the reaper hold, 60 s, and the slowest server, SQL Server, 180 s) plus
    // 60 s for the test itself, and no repo adds a flag for each project.
    const { timeout = test.timeout, flags = [], bun = false } = options ?? {};
    const serial = flags.filter(
      (flag, at) =>
        flag.startsWith('--test-concurrency') ||
        /^--(?:experimental-)?test-isolation=none$/.test(flag) ||
        (/^--(?:experimental-)?test-isolation$/.test(flag) &&
          flags[at + 1] === 'none'),
    );
    if (serial.length > 0) {
      throw new Error(
        `The flags option of @zukhruf/nx/test holds ${serial.join(' ')}: the runner owns how many test files start at once (Node's default in each run, and at most os.availableParallelism() test files at once on the machine, ADR 0030), and the tests of a file run at the same time (ADR 0026, #6729), so a flag that limits the files or shares one process between them is refused. Fix the shared state that needs it instead.`,
      );
    }
    const configFiles = files.filter((file) =>
      ['package.json', 'project.json'].includes(basename(file)),
    );
    const rootFiles = projectRootFiles(configFiles, context.workspaceRoot);
    const roots = new Set(rootFiles.map((file) => dirname(file)));
    // The tests of a mod import `claude-code/testing`, so only `claude plugin
    // test`, the test target of the mod area, runs them (ADR 0036).
    const modRoots = new Set(
      mods(files, roots, context.workspaceRoot).map(({ root }) => root),
    );
    const owned = new Map<string, string[]>();
    for (const file of files.filter((file) => testFile.test(file))) {
      const root = nearestRoot(roots, dirname(file));
      if (root !== undefined && root !== '.' && !modRoots.has(root)) {
        owned.set(root, [
          ...(owned.get(root) ?? []),
          normalizePath(relative(root, file)),
        ]);
      }
    }
    // A test target keeps run-commands' default hash of every external
    // dependency: a test can spawn an npm tool that it does not import.
    const runner = scriptInputs(context.workspaceRoot, runnerFiles).filter(
      (input) => typeof input === 'string',
    );
    const vitestRoots = new Set(
      files
        .filter((file) => vitestConfig.test(basename(file)))
        .map((file) => dirname(file)),
    );
    const viteConfigs = new Map(
      files
        .filter((file) => viteConfig.test(basename(file)))
        .map((file) => [dirname(file), file]),
    );
    return createNodesFromFiles(
      async (file) => {
        const root = dirname(file);
        const tests = owned.get(root);
        if (
          tests === undefined ||
          vitestRoots.has(root) ||
          (await hasViteTest(context.workspaceRoot, viteConfigs.get(root)))
        ) {
          return {};
        }
        const projectRoot = join(context.workspaceRoot, root);
        // Outside every project, so the state is no input of a test target
        // and no file of a commit (ADR 0027).
        const failedFirst = join(
          context.workspaceRoot,
          'node_modules/.cache/@zukhruf/nx/test',
          root,
          'failed-first.json',
        );
        const command = [
          `${node} "${normalizePath(relative(projectRoot, run))}" --test --no-warnings --failed-first="${normalizePath(relative(projectRoot, failedFirst))}"`,
          `--test-timeout=${timeout}`,
          ...new Set(flags),
          '--test-reporter=spec --test-reporter-destination=stdout',
          '--test-reporter=junit --test-reporter-destination=test-results.xml',
          ...selection(tests),
          '{args}',
        ].join(' ');
        const projectFiles = fileInputs(getNamedInputs(projectRoot, context));
        const test: TargetConfiguration = {
          executor: 'nx:run-commands',
          options: { command, cwd: '{projectRoot}' },
          outputs: [
            '{projectRoot}/test-results.xml',
            '{projectRoot}/test-cpu.jsonl',
          ],
          cache: true,
          inputs: [...projectFiles, ...machine, ...instrumentation, ...runner],
          dependsOn: ['^build'],
        };
        if (!bun) {
          return { projects: { [root]: { targets: { test } } } };
        }
        const testBun: TargetConfiguration = {
          executor: 'nx:run-commands',
          options: {
            command: [
              `${node} "${normalizePath(relative(projectRoot, runBun))}" --parallel --concurrent --timeout=${timeout}`,
              ...notTestFiles.map(
                (pattern) => `--path-ignore-patterns="${pattern}"`,
              ),
              ...bunSelection(tests),
              '{args}',
            ].join(' '),
            cwd: '{projectRoot}',
          },
          cache: true,
          inputs: [
            ...projectFiles,
            ...bunMachine,
            ...instrumentation,
            ...bunInstrumentation,
            ...scriptInputs(context.workspaceRoot, bunRunnerFiles).filter(
              (input) => typeof input === 'string',
            ),
          ],
          dependsOn: ['^build'],
        };
        return {
          projects: { [root]: { targets: { test, 'test-bun': testBun } } },
        };
      },
      rootFiles,
      options,
      context,
    );
  },
];

// One glob for each top-level folder with test files, and one glob with no
// `**` for the test files directly in the root (ADR 0004), each marked for
// `run.ts`, which drops them when the run names its own test files.
function selection(tests: string[]) {
  const extensions = new Map<string, Set<string>>();
  for (const test of tests) {
    const slash = test.indexOf('/');
    const folder = slash === -1 ? '' : test.slice(0, slash);
    extensions.set(
      folder,
      (extensions.get(folder) ?? new Set()).add(extname(test).slice(1)),
    );
  }
  return [...extensions]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([folder, found]) => {
      const extension =
        found.size === 1
          ? [...found].join('')
          : `{${[...found].toSorted().join(',')}}`;
      return `--selection="${folder === '' ? '' : `${folder}/**/`}*.test.${extension}"`;
    });
}

// Each top-level folder with test files, and each test file directly in the
// root, as `.` would run every folder. Without `./`, Bun takes a word as a part
// of any path: `src` also runs `fixtures/inner/src`. Each is marked for
// `run-bun.ts`, which drops them when the run names its own test files.
function bunSelection(tests: string[]) {
  const paths = new Set(tests.map((test) => `./${test.replace(/\/.*$/s, '')}`));
  return [...paths].toSorted().map((path) => `--selection="${path}"`);
}

function isVite(module: unknown): module is typeof import('vite') {
  return (
    typeof module === 'object' &&
    module !== null &&
    'resolveConfig' in module &&
    typeof module.resolveConfig === 'function'
  );
}

// The rule of `@nx/vitest`: a `vite.config.*` whose resolved config has
// `test` makes a Vitest project (`@nx/vitest/dist/src/plugins/plugin.js:
// 120-138`). Vite is loaded from the workspace, and only when a root has a
// `vite.config.*`.
async function hasViteTest(workspaceRoot: string, file: string | undefined) {
  if (file === undefined) {
    return false;
  }
  const path = createRequire(join(workspaceRoot, 'package.json')).resolve(
    'vite',
  );
  const vite: unknown = await import(pathToFileURL(path).href);
  if (!isVite(vite)) throw new TypeError(`${path} exports no resolveConfig`);
  const config = await vite.resolveConfig(
    { configFile: join(workspaceRoot, file), mode: 'development' },
    'build',
  );
  return 'test' in config && Boolean(config.test);
}
