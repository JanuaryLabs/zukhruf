import { readFileSync, realpathSync } from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import { basename, dirname, extname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  type CreateNodes,
  type TargetConfiguration,
  createNodesFromFiles,
} from '@nx/devkit';
import { getNamedInputs } from '@nx/devkit/internal';

import test from '../../test.json' with { type: 'json' };
import { workspaceInput } from '../inputs/workspace-input.ts';
import { modFiles, mods } from '../mod/mods.ts';
import { nearestRoot, projectRootFiles } from '../project-roots.ts';
import { documentation } from './documentation.ts';
import { testFile } from './test-file.ts';

export interface TestOptions {
  timeout?: number;
  flags?: string[];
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
const node =
  extname(run) === '.ts' ? 'node --conditions=@zukhruf/source' : 'node';

// A test result holds only for the machine and the Docker engine that ran it
// (ADR 0023): Nx hashes neither the Node version, the platform nor the CPU
// type by default, so a cache would serve a macOS pass to a Linux run.
const machine: TargetConfiguration['inputs'] = [
  { runtime: 'node -p process.version+process.platform+process.arch' },
  { env: 'DOCKER_CONTEXT' },
  { env: 'DOCKER_HOST' },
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
// and the packages of the workspace that its package needs at run time, which
// the runner loads by their source. In a workspace that holds them as its own
// source, as zukhruf holds this package and @zukhruf/process, no project of a
// test depends on them, so they join the key of each test target. In
// node_modules the lockfile keys them already, and Nx hashes no file outside
// the workspace (#7054).
const runnerFiles = [
  run,
  ...['scripts/concurrent-tests', 'concurrent-node-test', 'test-file'].map(
    (name) =>
      join(import.meta.dirname, `${name}${extname(import.meta.filename)}`),
  ),
  join(import.meta.dirname, '..', '..', 'test.json'),
];
// createNodes runs in every Nx command of the workspace, so an unreadable
// manifest or a dependency that does not resolve is left out instead of
// failing the graph.
function resolveManifest(name: string, from: string) {
  try {
    const found = findPackageJSON(name, pathToFileURL(from));
    return found === undefined ? undefined : realpathSync(found);
  } catch {
    return undefined;
  }
}
function runtimeWorkspacePackages(workspaceRoot: string) {
  const own = findPackageJSON(pathToFileURL(import.meta.filename));
  if (own === undefined) {
    return [];
  }
  const ownManifest = realpathSync(own);
  const seen = new Set([dirname(ownManifest)]);
  const folders: string[] = [];
  const walk = (manifest: string) => {
    let dependencies: Record<string, string>;
    try {
      ({ dependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8')));
    } catch {
      return;
    }
    for (const name of Object.keys(dependencies)) {
      const dependencyManifest = resolveManifest(name, manifest);
      if (dependencyManifest === undefined) {
        continue;
      }
      const root = dirname(dependencyManifest);
      const folder = workspaceInput(workspaceRoot, root);
      if (folder.kind === 'source' && !seen.has(root)) {
        seen.add(root);
        folders.push(folder.input);
        walk(dependencyManifest);
      }
    }
  };
  walk(ownManifest);
  return folders;
}
function runnerInputs(workspaceRoot: string) {
  if (workspaceInput(workspaceRoot, import.meta.dirname).kind !== 'source') {
    return [];
  }
  return [
    ...runnerFiles.flatMap((file) => {
      const located = workspaceInput(workspaceRoot, file);
      return located.kind === 'source' ? [located.input] : [];
    }),
    // A test file of a dependency is no part of what the runner loads.
    ...runtimeWorkspacePackages(workspaceRoot).flatMap((folder) => [
      `${folder}/**/*`,
      `!${folder}/**/*.test.{ts,mts,cts,js,mjs}`,
    ]),
  ];
}

/**
 * Gives the `test` target, a `node --test` run, to each project root that
 * owns test files and is not a Vitest project (ADR 0004), cached and keyed by
 * the Node version, the platform, the CPU type and the Docker engine (ADR
 * 0023). Every project gets the same command: a Docker test needs no tag, no
 * global setup and no `--test-force-exit`, because each test process of
 * `@zukhruf/testing` is a run of its own and exits by itself (ADR 0005). Its
 * runner owns how many files start at once (Node's default in each run, and at
 * most os.availableParallelism() test files at once on the machine, ADR 0030)
 * and runs the tests of a file at the same time, so `flags` takes no
 * `--test-concurrency` and no `--test-isolation=none` (ADR 0026).
 */
export const createNodes: CreateNodes<TestOptions> = [
  `{package.json,**/package.json,project.json,**/project.json,**/*.test.{ts,mts,cts,js,mjs},**/{vite,vitest}.config.{js,ts,mjs,mts,cjs,cts},${modFiles}}`,
  async (files, options, context) => {
    // The defaults of ADR 0004: the timeout of test.json, 300 s, is the sum of
    // the readiness bounds of @zukhruf/testing that one test can pay in a row
    // (the reaper hold, 60 s, and the slowest server, SQL Server, 180 s) plus
    // 60 s for the test itself, and no repo adds a flag for each project.
    const { timeout = test.timeout, flags = [] } = options ?? {};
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
        owned.set(root, [...(owned.get(root) ?? []), relative(root, file)]);
      }
    }
    const runner = runnerInputs(context.workspaceRoot);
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
          `${node} "${relative(projectRoot, run)}" --test --no-warnings --failed-first="${relative(projectRoot, failedFirst)}"`,
          `--test-timeout=${timeout}`,
          ...new Set(flags),
          '--test-reporter=spec --test-reporter-destination=stdout',
          '--test-reporter=junit --test-reporter-destination=test-results.xml',
          ...selection(tests),
          '{args}',
        ].join(' ');
        const test: TargetConfiguration = {
          executor: 'nx:run-commands',
          options: { command, cwd: '{projectRoot}' },
          outputs: ['{projectRoot}/test-results.xml'],
          cache: true,
          inputs: [
            ...fileInputs(getNamedInputs(projectRoot, context)),
            ...machine,
            ...runner,
          ],
          dependsOn: ['^build'],
        };
        return { projects: { [root]: { targets: { test } } } };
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

// The rule of `@nx/vitest`: a `vite.config.*` whose resolved config has
// `test` makes a Vitest project (`@nx/vitest/dist/src/plugins/plugin.js:
// 120-138`). Vite is loaded from the workspace, and only when a root has a
// `vite.config.*`.
async function hasViteTest(workspaceRoot: string, file: string | undefined) {
  if (file === undefined) {
    return false;
  }
  const vite: typeof import('vite') = await import(
    pathToFileURL(
      createRequire(join(workspaceRoot, 'package.json')).resolve('vite'),
    ).href
  );
  const config = await vite.resolveConfig(
    { configFile: join(workspaceRoot, file), mode: 'development' },
    'build',
  );
  return 'test' in config && Boolean(config.test);
}
