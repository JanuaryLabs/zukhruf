import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { basename, dirname, join, posix } from 'node:path';

import { describe, test } from '@zukhruf/parameterized-test';
import { ExitError } from '@zukhruf/process';

import { runModule } from './testing/run-module.ts';
import { isRecord } from './unknown-values.ts';

interface Load {
  readonly url: string;
  /** Each module that asked for this one. */
  readonly importers: readonly string[];
}

// The child records loads, not resolutions: @nx/eslint-plugin resolves
// prettier as a presence probe for configs that this package never builds.
// require() behind lazy getters (Nx's flat configs) goes through the same hooks.
const recorder = `
import { registerHooks } from 'node:module';
const importers = new Map();
const loads = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (context.parentURL !== undefined)
      importers.set(result.url, (importers.get(result.url) ?? new Set()).add(context.parentURL));
    return result;
  },
  load(url, context, nextLoad) {
    loads.add(url);
    return nextLoad(url, context);
  },
});
await import(process.argv[1]);
process.stdout.write(
  JSON.stringify([...loads].map((url) => ({ url, importers: [...(importers.get(url) ?? [])] }))),
);
`;

async function loadsOf(specifier: string): Promise<Load[]> {
  const run = await runModule(recorder, [import.meta.resolve(specifier)]);
  if (run.exitCode !== 0) throw new ExitError(`import(${specifier})`, run);
  const loads: unknown = JSON.parse(run.stdout);
  if (!Array.isArray(loads)) throw new Error('The child printed no loads.');
  return loads.filter(isRecord).map((load) => ({
    url: String(load['url']),
    importers: Array.isArray(load['importers'])
      ? load['importers'].map(String)
      : [],
  }));
}

function readManifest(folder: string): Record<string, unknown> {
  const manifest: unknown = JSON.parse(
    readFileSync(join(folder, 'package.json'), 'utf8'),
  );
  if (!isRecord(manifest)) throw new Error(`${folder}: no manifest`);
  return manifest;
}

// The nearest package.json with a name: a nested { "type": "module" } file
// (dist/esm/package.json) marks a format, not a package. Nx loads its native
// addon from a copy in the temp folder, which lies in no package; the original
// is in @nx/nx-<platform>, an optional dependency of nx.
function packageFolderOf(url: string): string | null {
  let manifestPath = findPackageJSON(url);
  while (
    manifestPath !== undefined &&
    basename(manifestPath) === 'package.json'
  ) {
    const folder = dirname(manifestPath);
    if (typeof readManifest(folder)['name'] === 'string') {
      return realpathSync(folder);
    }
    manifestPath = findPackageJSON('..', manifestPath);
  }
  return null;
}

function nameOf(folder: string | null): string {
  return folder === null ? 'no package' : String(readManifest(folder)['name']);
}

// Node's node_modules lookup from the folder of the package that declares the
// edge; a declared optional peer that is not installed has no folder.
function installedFolder(name: string, from: string): string | null {
  for (let folder = from; ; folder = dirname(folder)) {
    const candidate = join(folder, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) {
      return realpathSync(candidate);
    }
    if (dirname(folder) === folder) return null;
  }
}

const packageRoot = packageFolderOf(import.meta.resolve('@zukhruf/eslint'));
if (packageRoot === null)
  throw new Error('@zukhruf/eslint has no package.json');

const exportsMap = readManifest(packageRoot)['exports'];
if (!isRecord(exportsMap)) throw new Error('@zukhruf/eslint has no exports');
const specifiers = Object.keys(exportsMap)
  .filter((subpath) => subpath !== './package.json')
  .map((subpath) => posix.join('@zukhruf/eslint', subpath));

// The peers that the source imports. The host owns the one copy of each: it
// runs ESLint, its compiler and its Nx, and Nx's own presets register the
// plugin @typescript-eslint from the host's typescript-eslint. A plugin or a
// parser is a dependency: as a peer, the host had to install it by hand
// (ADR 0036).
const HOST_OWNED = [
  '@nx/devkit',
  '@nx/eslint-plugin',
  'eslint',
  'typescript',
  'typescript-eslint',
];

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('exports', () => {
  void test.each(specifiers, (specifier) =>
    test(`each package that ${specifier} imports is a dependency or a peer that the host owns, so a host installs no lint plugin for it`, async () => {
      // Arrange
      const { dependencies } = readManifest(packageRoot);
      const dependencyNames = isRecord(dependencies)
        ? Object.keys(dependencies)
        : [];
      const brought = new Set(
        [...dependencyNames, ...HOST_OWNED].map((name) =>
          installedFolder(name, packageRoot),
        ),
      );

      // Act
      const loads = await loadsOf(specifier);

      // Assert
      const folders = new Map(
        loads
          .filter(({ url }) => url.startsWith('file:'))
          .map(({ url }) => [url, packageFolderOf(url)]),
      );
      const imported = new Set(
        loads
          .filter(({ importers }) =>
            importers.some((importer) => folders.get(importer) === packageRoot),
          )
          .flatMap(({ url }) => folders.get(url) ?? [])
          .filter((folder) => folder !== packageRoot),
      );
      assert.ok(imported.size > 0, `${specifier} imported no package`);
      assert.deepEqual(
        [...imported].filter((folder) => !brought.has(folder)).map(nameOf),
        [],
      );
    }),
  );

  test('@zukhruf/eslint loads neither plugin of modern-node, so a lint that does not use it does not load them', async () => {
    // Act
    const names = (await loadsOf('@zukhruf/eslint'))
      .filter(({ url }) => url.startsWith('file:'))
      .map(({ url }) => nameOf(packageFolderOf(url)));

    // Assert
    assert.ok(names.length > 0, '@zukhruf/eslint loaded no modules');
    assert.equal(names.includes('@e18e/eslint-plugin'), false);
    assert.equal(names.includes('eslint-plugin-unicorn'), false);
  });

  test('@zukhruf/eslint loads no @shadcn/lint, so a lint that does not opt into shadcn-strict does not load it', async () => {
    // Act
    const names = (await loadsOf('@zukhruf/eslint'))
      .filter(({ url }) => url.startsWith('file:'))
      .map(({ url }) => nameOf(packageFolderOf(url)));

    // Assert
    assert.ok(names.length > 0, '@zukhruf/eslint loaded no modules');
    assert.equal(names.includes('@shadcn/lint'), false);
  });

  test('@zukhruf/eslint loads no eslint-plugin-better-tailwindcss, so a lint that does not opt into tailwind does not load it', async () => {
    // Act
    const names = (await loadsOf('@zukhruf/eslint'))
      .filter(({ url }) => url.startsWith('file:'))
      .map(({ url }) => nameOf(packageFolderOf(url)));

    // Assert
    assert.ok(names.length > 0, '@zukhruf/eslint loaded no modules');
    assert.equal(names.includes('eslint-plugin-better-tailwindcss'), false);
  });
});
