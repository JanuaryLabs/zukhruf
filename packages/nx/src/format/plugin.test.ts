import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseJson } from '@nx/devkit';

import { workspace as temporaryWorkspace } from '../testing/workspace.ts';

const pluginEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/format'));

const formatted = 'export const value = 1;\n';
const unformatted = 'export const   value=1\n';

// Nx and Prettier linked from zukhruf, and the plugin entry in `nx.json`.
const workspace = (
  signal: AbortSignal,
  files: Record<string, string>,
  plugin: string | object = pluginEntry,
) =>
  temporaryWorkspace<{ options: { command: string } }>({
    files,
    plugins: [plugin],
    links: ['nx', 'prettier'],
    packages: {},
    signal,
  });

const packageJson = (name: string) =>
  `${JSON.stringify({ name, version: '0.0.0' }, null, 2)}\n`;

test('a workspace root with an nx key gets no format targets, so each file is checked once', async (t) => {
  await using probe = await workspace(t.signal, {
    'package.json': `${JSON.stringify({ name: 'probe', private: true, nx: {}, workspaces: ['packages/*'] })}\n`,
    'packages/a/package.json': packageJson('a'),
    'packages/a/index.ts': unformatted,
  });

  const projects = parseJson<string[]>(
    (await probe.nx('show', 'projects', '--json')).output,
  );
  const root = await probe.targets('probe');
  const run = await probe.nx(
    'run-many',
    '-t',
    'format:check',
    '--skip-nx-cache',
  );

  assert.ok(projects.includes('probe'));
  assert.deepEqual(
    [root['format'], root['format:check']],
    [undefined, undefined],
  );
  assert.equal(
    run.output.match(/packages\/a\/index\.ts/g)?.length,
    1,
    run.output,
  );
});

test('format:check fails on an unformatted file and leaves it as it was', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson('a'),
    'packages/a/index.ts': unformatted,
  });

  const run = await probe.nx('run', 'a:format:check', '--skip-nx-cache');

  assert.notEqual(run.exitCode, 0, run.output);
  assert.match(run.output, /packages\/a\/index\.ts/);
  assert.equal(await probe.read('packages/a/index.ts'), unformatted);
});

test('format:check runs again when the Prettier config changes', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson('a'),
    'packages/a/index.ts': 'export const value = "a";\n',
    'prettier.config.mjs': 'export default { singleQuote: false };\n',
  });
  const first = await probe.nx('run', 'a:format:check');

  await probe.write(
    'prettier.config.mjs',
    'export default { singleQuote: true };\n',
  );
  const second = await probe.nx('run', 'a:format:check');

  assert.equal(first.exitCode, 0, first.output);
  assert.notEqual(second.exitCode, 0, second.output);
  assert.match(second.output, /packages\/a\/index\.ts/);
});

test('format:check reads the Prettier plugins that the config names', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson('a'),
    '.prettierrc': `${JSON.stringify({ plugins: ['@trivago/prettier-plugin-sort-imports'] })}\n`,
  });

  const shown = await probe.nx('show', 'project', 'a', '--json');

  const configuration = parseJson<{
    targets: { 'format:check': { inputs: unknown[] } };
  }>(shown.stdout);
  assert.deepEqual(
    configuration.targets['format:check'].inputs.filter(
      (input) => typeof input === 'object',
    ),
    [
      {
        externalDependencies: [
          'prettier',
          '@trivago/prettier-plugin-sort-imports',
        ],
      },
    ],
  );
});

test('format writes the formatted file', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson('a'),
    'packages/a/index.ts': unformatted,
  });

  const run = await probe.nx('run', 'a:format');

  assert.equal(run.exitCode, 0, run.output);
  assert.equal(await probe.read('packages/a/index.ts'), formatted);
});
