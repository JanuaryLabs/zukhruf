import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { workspace as temporaryWorkspace } from '../testing/workspace.ts';

const pluginEntry = fileURLToPath(
  import.meta.resolve('@zukhruf/nx/api-report'),
);

// Nx linked from zukhruf, the plugin entry in `nx.json`, and the lockfile
// entries of the packages that key the targets of an installed plugin.
const workspace = (signal: AbortSignal, files: Record<string, string>) =>
  temporaryWorkspace<{
    options: { command: string };
    dependsOn?: string[];
    cache?: boolean;
    inputs?: unknown[];
  }>({
    files,
    plugins: [pluginEntry],
    links: ['nx'],
    packages: {
      'node_modules/@zukhruf/nx': { version: '0.8.70', license: 'MIT' },
      'node_modules/@microsoft/api-extractor': {
        version: '7.61.0',
        license: 'MIT',
      },
    },
    signal,
  });

// A package whose build copies its handwritten declaration files from
// `types/` to `dist/`, as a TypeScript build emits them.
const packageJson = (manifest: object) =>
  `${JSON.stringify(
    {
      version: '1.0.0',
      type: 'module',
      ...manifest,
      nx: {
        targets: {
          build: {
            command: `node -e "require('fs').cpSync('types', 'dist', { recursive: true })"`,
            options: { cwd: '{projectRoot}' },
            inputs: ['{projectRoot}/types/**/*'],
            outputs: ['{projectRoot}/dist'],
            cache: true,
          },
        },
      },
    },
    null,
    2,
  )}\n`;

const twoEntries = {
  name: '@scope/a',
  exports: {
    '.': { types: './dist/index.d.ts', default: './dist/index.js' },
    './sub/path': { types: './dist/sub.d.ts', default: './dist/sub.js' },
    './package.json': './package.json',
  },
};

test('a published package with types exports gets api-report and api-report:update after its build, and a private package or one with no types export gets neither', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson(twoEntries),
    'packages/private/package.json': packageJson({
      ...twoEntries,
      name: '@scope/private',
      private: true,
    }),
    'packages/untyped/package.json': packageJson({
      name: '@scope/untyped',
      exports: { '.': './dist/index.js' },
    }),
  });

  const published = await probe.targets('@scope/a');
  const hidden = await probe.targets('@scope/private');
  const untyped = await probe.targets('@scope/untyped');

  const check = published['api-report'];
  const update = published['api-report:update'];
  assert.ok(check);
  assert.ok(update);
  assert.match(
    check.options.command,
    /^node "[^"]+\/run\.(?:ts|js)" --temp-folder="\.\.\/\.\.\/node_modules\/\.cache\/@zukhruf\/nx\/api-report\/packages\/a"$/,
  );
  assert.equal(update.options.command, `${check.options.command} --update`);
  assert.deepEqual(
    [check.dependsOn, check.cache, update.dependsOn, update.cache],
    [['build'], true, ['build'], false],
  );
  assert.deepEqual(
    [hidden, untyped].map((targets) =>
      Object.keys(targets).filter((name) => name.startsWith('api-report')),
    ),
    [[], []],
  );
});

test('api-report fails on a changed export and writes nothing, and passes after api-report:update writes one report for each entry', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson(twoEntries),
    'packages/a/types/index.d.ts':
      'export declare function hello(name: string): string;\n',
    'packages/a/types/sub.d.ts': 'export declare const depth: number;\n',
  });

  const missing = await probe.nx('run', '@scope/a:api-report');
  const unwritten = await readdir(join(probe.path, 'packages/a')).then(
    (names) => names.includes('etc'),
  );
  const written = await probe.nx('run', '@scope/a:api-report:update');
  const reports = (await readdir(join(probe.path, 'packages/a/etc'))).sort();
  const sub = await probe.read('packages/a/etc/a.sub-path.api.md');
  const current = await probe.nx('run', '@scope/a:api-report');
  await probe.write(
    'packages/a/types/index.d.ts',
    'export declare function hello(name: string, greeting: string): string;\n',
  );
  const changed = await probe.nx('run', '@scope/a:api-report');
  const rewritten = await probe.nx('run', '@scope/a:api-report:update');
  const main = await probe.read('packages/a/etc/a.api.md');
  const again = await probe.nx('run', '@scope/a:api-report');

  assert.notEqual(missing.exitCode, 0, missing.output);
  assert.equal(unwritten, false);
  assert.equal(written.exitCode, 0, written.output);
  assert.deepEqual(reports, ['a.api.md', 'a.sub-path.api.md']);
  assert.match(sub, /export const depth: number;/);
  assert.equal(current.exitCode, 0, current.output);
  assert.notEqual(changed.exitCode, 0, changed.output);
  assert.match(
    changed.output,
    /\+export function hello\(name: string, greeting: string\): string;/,
  );
  assert.equal(rewritten.exitCode, 0, rewritten.output);
  assert.match(
    main,
    /export function hello\(name: string, greeting: string\): string;/,
  );
  assert.equal(again.exitCode, 0, again.output);
});

test('a report that no exports entry gives fails api-report, and api-report:update removes it', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson({
      name: '@scope/a',
      exports: { '.': { types: './dist/index.d.ts' } },
    }),
    'packages/a/types/index.d.ts': 'export declare const value: number;\n',
  });
  const written = await probe.nx('run', '@scope/a:api-report:update');
  await probe.write('packages/a/etc/a.gone.api.md', 'An old entry.\n');

  const stale = await probe.nx('run', '@scope/a:api-report');
  const removed = await probe.nx('run', '@scope/a:api-report:update');
  const reports = await readdir(join(probe.path, 'packages/a/etc'));
  const current = await probe.nx('run', '@scope/a:api-report');

  assert.equal(written.exitCode, 0, written.output);
  assert.notEqual(stale.exitCode, 0, stale.output);
  assert.match(stale.output, /etc\/a\.gone\.api\.md has no entry/);
  assert.equal(removed.exitCode, 0, removed.output);
  assert.deepEqual(reports, ['a.api.md']);
  assert.equal(current.exitCode, 0, current.output);
});

test("a package whose API names a global of the dom lib gets its report when its tsconfig.lib.json's lib holds dom", async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson({
      name: '@scope/a',
      exports: { '.': { types: './dist/index.d.ts' } },
    }),
    'packages/a/tsconfig.lib.json': `${JSON.stringify({
      compilerOptions: { lib: ['ESNext', 'DOM'] },
    })}\n`,
    'packages/a/types/index.d.ts':
      'export declare function load(module: WebAssembly.Module): void;\n',
  });

  const written = await probe.nx('run', '@scope/a:api-report:update');
  const report = await probe.read('packages/a/etc/a.api.md');
  const current = await probe.nx('run', '@scope/a:api-report');

  assert.equal(written.exitCode, 0, written.output);
  assert.match(
    report,
    /export function load\(module: WebAssembly\.Module\): void;/,
  );
  assert.equal(current.exitCode, 0, current.output);
});

test("api-report's inputs hold the project's tsconfig.lib.json and each file it extends, a workspace file by its path and an installed one by its package, and the tsconfig.lib.json of a project that has none", async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson(twoEntries),
    'packages/a/tsconfig.lib.json': `${JSON.stringify({
      extends: '../../tsconfig.base.json',
    })}\n`,
    'tsconfig.base.json': `${JSON.stringify({
      extends: '@scope/tsconfig/tsconfig.json',
    })}\n`,
    'node_modules/@scope/tsconfig/package.json': `${JSON.stringify({
      name: '@scope/tsconfig',
      version: '1.0.0',
    })}\n`,
    'node_modules/@scope/tsconfig/tsconfig.json': `${JSON.stringify({
      compilerOptions: { lib: ['ESNext', 'DOM'] },
    })}\n`,
    'packages/b/package.json': packageJson({ ...twoEntries, name: '@scope/b' }),
  });
  await probe.lockfile({
    'node_modules/@zukhruf/nx': { version: '0.8.70', license: 'MIT' },
    'node_modules/@microsoft/api-extractor': {
      version: '7.61.0',
      license: 'MIT',
    },
    'node_modules/@scope/tsconfig': { version: '1.0.0', license: 'MIT' },
  });

  const extended = (await probe.targets('@scope/a'))['api-report']?.inputs;
  const bare = (await probe.targets('@scope/b'))['api-report']?.inputs;

  assert.deepEqual(
    [
      extended?.filter((input) => String(input).includes('tsconfig')),
      extended?.filter((input) =>
        JSON.stringify(input).includes('@scope/tsconfig'),
      ),
      bare?.filter((input) => String(input).includes('tsconfig')),
    ],
    [
      ['{projectRoot}/tsconfig.lib.json', '{workspaceRoot}/tsconfig.base.json'],
      [{ externalDependencies: ['@scope/tsconfig'] }],
      ['{projectRoot}/tsconfig.lib.json'],
    ],
  );
});

test('a subpath pattern gives a report for each built declaration file it matches, except a subpath that a null entry hides', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/a/package.json': packageJson({
      name: '@scope/a',
      exports: {
        './hidden': null,
        './*': {
          types: './dist/stores/*/index.d.ts',
          default: './dist/stores/*/index.js',
        },
      },
    }),
    'packages/a/types/stores/memory/index.d.ts':
      'export declare const memory: number;\n',
    'packages/a/types/stores/hidden/index.d.ts':
      'export declare const hidden: number;\n',
  });

  const written = await probe.nx('run', '@scope/a:api-report:update');
  const reports = await readdir(join(probe.path, 'packages/a/etc'));
  const memory = await probe.read('packages/a/etc/a.memory.api.md');

  assert.equal(written.exitCode, 0, written.output);
  assert.deepEqual(reports, ['a.memory.api.md']);
  assert.match(memory, /export const memory: number;/);
});
