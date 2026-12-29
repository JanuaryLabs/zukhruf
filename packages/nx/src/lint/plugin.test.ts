import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseJson } from '@nx/devkit';

import {
  workspace as temporaryWorkspace,
  zukhrufModules,
} from '../testing/workspace.ts';

const pluginEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/lint'));

const eslintEntry = { plugin: '@nx/eslint/plugin' };

// The lockfile entries of an installed `@zukhruf/eslint` with one peer and
// one dependency. Nx reads the edges and the hashes of a package only from
// the lockfile (`npm-parser.js:103,155-170`).
const installed = {
  'node_modules/@zukhruf/eslint': {
    version: '0.3.58',
    license: 'MIT',
    dependencies: { globals: '^17.13.0' },
    peerDependencies: { 'typescript-eslint': '^8.47.0' },
  },
  'node_modules/globals': {
    version: '17.13.0',
    license: 'MIT',
    integrity: 'sha512-globals',
  },
  'node_modules/typescript-eslint': { version: '8.47.0', license: 'MIT' },
};

const installedManifest = `${JSON.stringify({
  name: '@zukhruf/eslint',
  version: '0.3.58',
  dependencies: { globals: '^17.13.0' },
  peerDependencies: { 'typescript-eslint': '^8.47.0' },
})}\n`;

// Nx, `@nx/eslint` and ESLint linked from zukhruf, the plugin entries in
// `nx.json`, and the lockfile entries in `packages`.
const workspace = (
  signal: AbortSignal,
  files: Record<string, string>,
  plugins: (string | object)[],
  packages: Record<string, object>,
) =>
  temporaryWorkspace<{ inputs: unknown[] }>({
    files,
    plugins,
    links: ['nx', 'eslint', '@nx/eslint'],
    packages,
    signal,
  });

const externalInputs = async (
  probe: Awaited<ReturnType<typeof workspace>>,
  task: string,
) => {
  const shown = await probe.nx('show', 'target', 'inputs', task, '--json');
  assert.equal(shown.exitCode, 0, shown.output);
  const inputs = parseJson<{ external: string[] }>(shown.stdout);
  return inputs.external;
};

const packageJson = (name: string) =>
  `${JSON.stringify({ name, version: '0.0.0' }, null, 2)}\n`;

const linted = {
  'eslint.config.mjs': 'export default [{}];\n',
  'packages/a/package.json': packageJson('a'),
  'packages/a/index.js': 'export const value = 1;\n',
  'node_modules/@zukhruf/eslint/package.json': installedManifest,
};

test('lint runs again when a peer of @zukhruf/eslint changes its version', async (t) => {
  await using probe = await workspace(
    t.signal,
    linted,
    [eslintEntry, pluginEntry],
    installed,
  );
  // An installed @zukhruf/eslint ships the bin that lint:overrides runs; this
  // one finds no weakened rule.
  await mkdir(join(probe.path, 'node_modules/.bin'), { recursive: true });
  await writeFile(
    join(probe.path, 'node_modules/.bin/zukhruf-eslint-overrides'),
    '#!/bin/sh\nexit 0\n',
    { mode: 0o755 },
  );
  const first = await probe.nx('run', 'a:lint');
  const cached = await probe.nx('run', 'a:lint');

  await probe.lockfile({
    ...installed,
    'node_modules/typescript-eslint': { version: '8.48.0', license: 'MIT' },
  });
  const bumped = await probe.nx('run', 'a:lint');

  assert.equal(first.exitCode, 0, first.output);
  assert.match(
    cached.output,
    /Nx read the output from the cache instead of running the command for 2 out of 2 tasks/,
  );
  assert.equal(bumped.exitCode, 0, bumped.output);
  assert.doesNotMatch(bumped.output, /Nx read the output from the cache/);
});

test('the plugin stops the graph when it comes before @nx/eslint/plugin, when a second @nx/eslint/plugin entry comes after it, or when no @nx/eslint/plugin entry exists', async (t) => {
  await using first = await workspace(
    t.signal,
    linted,
    [pluginEntry, eslintEntry],
    installed,
  );
  await using second = await workspace(
    t.signal,
    linted,
    [
      { ...eslintEntry, include: ['packages/a/**'] },
      pluginEntry,
      { ...eslintEntry, exclude: ['packages/a/**'] },
    ],
    installed,
  );
  await using third = await workspace(
    t.signal,
    linted,
    [pluginEntry],
    installed,
  );

  const shown = await Promise.all(
    [first, second, third].map((probe) =>
      probe.nx('show', 'project', 'a', '--json'),
    ),
  );

  assert.deepEqual(
    shown.filter(
      (result) =>
        result.exitCode === 0 ||
        !/List @zukhruf\/nx\/lint after each @nx\/eslint\/plugin entry/.test(
          result.output,
        ),
    ),
    [],
  );
});

test('the plugin stops the graph when @zukhruf/eslint does not resolve', async (t) => {
  const { 'node_modules/@zukhruf/eslint/package.json': _, ...files } = linted;
  await using probe = await workspace(
    t.signal,
    files,
    [eslintEntry, pluginEntry],
    {},
  );

  const shown = await probe.nx('show', 'project', 'a', '--json');

  assert.notEqual(shown.exitCode, 0, shown.output);
  assert.match(shown.output, /cannot resolve @zukhruf\/eslint/);
});

test('a workspace package that a workspace @zukhruf/eslint loads gives its src files, and so does each workspace package it loads in turn; only installed packages give their names', async (t) => {
  const { 'node_modules/@zukhruf/eslint/package.json': _, ...files } = linted;
  const manifest = (name: string, fields: object) =>
    `${JSON.stringify({ name, version: '0.0.0', ...fields })}\n`;
  await using probe = await workspace(
    t.signal,
    {
      ...files,
      'packages/lint-rules/package.json': manifest('@zukhruf/eslint', {
        dependencies: { '@zukhruf/evals': '^0.0.0', globals: '^17.13.0' },
        peerDependencies: { 'typescript-eslint': '^8.47.0' },
      }),
      'packages/evals/package.json': manifest('@zukhruf/evals', {
        dependencies: { '@zukhruf/fs': '^0.0.0', yaml: '^2.9.1' },
      }),
      // A peer back to the package that loads it: the walk ends.
      'packages/fs/package.json': manifest('@zukhruf/fs', {
        peerDependencies: { '@zukhruf/evals': '^0.0.0' },
      }),
      'node_modules/globals/package.json': manifest('globals', {}),
      'node_modules/typescript-eslint/package.json': manifest(
        'typescript-eslint',
        {},
      ),
      'node_modules/yaml/package.json': manifest('yaml', {}),
    },
    [eslintEntry, pluginEntry],
    {
      'node_modules/@zukhruf/eslint': {
        resolved: 'packages/lint-rules',
        link: true,
      },
      'node_modules/@zukhruf/evals': { resolved: 'packages/evals', link: true },
      'node_modules/@zukhruf/fs': { resolved: 'packages/fs', link: true },
      'node_modules/globals': installed['node_modules/globals'],
      'node_modules/typescript-eslint':
        installed['node_modules/typescript-eslint'],
      'node_modules/yaml': { version: '2.9.1', license: 'ISC' },
    },
  );
  await mkdir(join(probe.path, 'node_modules/@zukhruf'));
  for (const [name, folder] of Object.entries({
    eslint: 'lint-rules',
    evals: 'evals',
    fs: 'fs',
  })) {
    await symlink(
      `../../packages/${folder}`,
      join(probe.path, 'node_modules/@zukhruf', name),
    );
  }

  const [targets, external] = await Promise.all([
    probe.targets('a'),
    externalInputs(probe, 'a:lint'),
  ]);

  assert.deepEqual(targets['lint']?.inputs.slice(-4), [
    '{workspaceRoot}/packages/lint-rules/src/**/*',
    '{workspaceRoot}/packages/evals/src/**/*',
    '{workspaceRoot}/packages/fs/src/**/*',
    { externalDependencies: ['yaml', 'globals', 'typescript-eslint'] },
  ]);
  assert.deepEqual(external.sort(), [
    'npm:eslint',
    'npm:globals',
    'npm:nx',
    'npm:typescript-eslint',
    'npm:yaml',
  ]);
});

type Target = {
  inputs: unknown[];
  dependsOn?: string[];
  cache?: boolean;
  outputs?: string[];
  options?: { command?: string; cwd?: string };
};

test('the include and the exclude of an @nx/eslint/plugin entry scope lint:overrides as they scope its lint', async (t) => {
  const files = {
    ...linted,
    'packages/b/package.json': packageJson('b'),
    'packages/b/index.js': 'export const value = 1;\n',
  };
  const scoped = (entry: object) =>
    temporaryWorkspace<Target>({
      files,
      plugins: [{ ...eslintEntry, ...entry }, pluginEntry],
      links: ['nx', 'eslint', '@nx/eslint'],
      packages: installed,
      signal: t.signal,
    });
  await using included = await scoped({ include: ['packages/a/**'] });
  await using excluded = await scoped({ exclude: ['packages/b/**'] });

  const shown = await Promise.all(
    [included, excluded].flatMap((probe) => ['a', 'b'].map(probe.targets)),
  );

  assert.deepEqual(
    shown.map((targets) => targets['lint:overrides'] !== undefined),
    [true, false, true, false],
  );
});

test('lint fails when the ESLint config of its project turns a rule of the preset off, and passes when the block that does it is named generated/…', async (t) => {
  const eslintFolder = join(zukhrufModules, '@zukhruf/eslint');
  const config = (name: string) =>
    [
      `import { defineConfig } from 'eslint/config';`,
      `import zukhruf from '@zukhruf/eslint';`,
      `export default defineConfig(`,
      `  { plugins: { zukhruf }, extends: ['zukhruf/base'] },`,
      `  { name: '${name}', files: ['packages/a/**'], rules: { 'zukhruf/no-silent-catch': 'off' } },`,
      `);`,
      '',
    ].join('\n');
  const host = async (name: string) => {
    const probe = await temporaryWorkspace<Target>({
      files: {
        ...linted,
        'eslint.config.mjs': config(name),
        'node_modules/@zukhruf/eslint/package.json': await readFile(
          join(eslintFolder, 'package.json'),
          'utf8',
        ),
      },
      plugins: [eslintEntry, pluginEntry],
      links: ['nx', 'eslint', '@nx/eslint'],
      packages: installed,
      signal: t.signal,
    });
    await symlink(
      join(eslintFolder, 'dist'),
      join(probe.path, 'node_modules/@zukhruf/eslint/dist'),
    );
    // npm makes the file of a bin executable when it installs the package;
    // tsc writes dist/overrides/cli.js without that mode.
    await writeFile(
      join(probe.path, 'node_modules/.bin/zukhruf-eslint-overrides'),
      '#!/bin/sh\nexec node "$(dirname "$0")/../@zukhruf/eslint/dist/overrides/cli.js" "$@"\n',
      { mode: 0o755 },
    );
    return probe;
  };
  await using weakened = await host('host/legacy');
  await using generated = await host('generated/x');

  const [failed, passed] = await Promise.all(
    [weakened, generated].map((probe) => probe.nx('run', 'a:lint')),
  );

  assert.notEqual(failed?.exitCode, 0, failed?.output);
  assert.match(
    failed?.output ?? '',
    /"host\/legacy": zukhruf\/no-silent-catch is off \(preset: error\)/,
  );
  assert.equal(passed?.exitCode, 0, passed?.output);
});

test('lint:overrides runs again when a file that targetDefaults gives lint changes', async (t) => {
  await using probe = await temporaryWorkspace<Target>({
    files: {
      ...linted,
      'eslint.config.mjs': [
        `import island from './island.eslint.config.mjs';`,
        'export default [...island];',
        '',
      ].join('\n'),
      'island.eslint.config.mjs': 'export default [{}];\n',
      'node_modules/.bin/zukhruf-eslint-overrides': '#!/bin/sh\nexit 0\n',
    },
    plugins: [eslintEntry, pluginEntry],
    links: ['nx', 'eslint', '@nx/eslint'],
    packages: installed,
    signal: t.signal,
  });
  await chmod(
    join(probe.path, 'node_modules/.bin/zukhruf-eslint-overrides'),
    0o755,
  );
  const nxJson = parseJson<object>(await probe.read('nx.json'));
  await writeFile(
    join(probe.path, 'nx.json'),
    `${JSON.stringify({
      ...nxJson,
      targetDefaults: {
        lint: { inputs: ['{workspaceRoot}/island.eslint.config.mjs'] },
      },
    })}\n`,
  );
  const first = await probe.nx('run', 'a:lint');
  const cached = await probe.nx('run', 'a:lint');

  await writeFile(
    join(probe.path, 'island.eslint.config.mjs'),
    'export default [{ rules: {} }];\n',
  );
  const changed = await probe.nx('run', 'a:lint');

  assert.equal(first.exitCode, 0, first.output);
  assert.match(
    cached.output,
    /Nx read the output from the cache instead of running the command for 2 out of 2 tasks/,
  );
  assert.equal(changed.exitCode, 0, changed.output);
  assert.doesNotMatch(changed.output, /Nx read the output from the cache/);
});

test('the lint of the workspace root fails on a file that no project holds and passes over a file of a project', async (t) => {
  const workspaceWith = (path: string) =>
    temporaryWorkspace<Target>({
      files: {
        ...linted,
        'eslint.config.mjs':
          "export default [{ rules: { 'no-debugger': 'error' } }];\n",
        [path]: 'debugger;\n',
      },
      plugins: [eslintEntry, pluginEntry],
      links: ['nx', 'eslint', '@nx/eslint'],
      packages: installed,
      signal: t.signal,
    });
  await using unowned = await workspaceWith('tools/release.js');
  await using owned = await workspaceWith('packages/a/release.js');

  const [failed, passed] = await Promise.all(
    [unowned, owned].map((probe) => probe.nx('run', 'probe:lint')),
  );

  assert.notEqual(failed?.exitCode, 0, failed?.output);
  assert.match(failed?.output ?? '', /tools\/release\.js[\s\S]*no-debugger/);
  assert.equal(passed?.exitCode, 0, passed?.output);
});

test('the lint of the workspace root skips the files that the root .gitignore and .nxignore ignore and still fails on a root file they keep', async (t) => {
  await using probe = await temporaryWorkspace<Target>({
    files: {
      ...linted,
      'eslint.config.mjs':
        "export default [{ rules: { 'no-debugger': 'error' } }];\n",
      '.gitignore': '# test apps\n.test-workspaces/\n*.generated.js\n',
      '.nxignore': '/scratch\n',
      '.test-workspaces/app/index.js': 'debugger;\n',
      'tools/deep/client.generated.js': 'debugger;\n',
      'scratch/probe.js': 'debugger;\n',
      'tools/release.js': 'debugger;\n',
    },
    plugins: [eslintEntry, pluginEntry],
    links: ['nx', 'eslint', '@nx/eslint'],
    packages: installed,
    signal: t.signal,
  });

  const run = await probe.nx('run', 'probe:lint');

  assert.notEqual(run.exitCode, 0, run.output);
  assert.match(run.output, /tools\/release\.js[\s\S]*no-debugger/);
  assert.doesNotMatch(
    run.output,
    /\.test-workspaces\/app|client\.generated\.js|scratch\/probe\.js/,
  );
  assert.match(run.output, /1 problem \(1 error/);
});
