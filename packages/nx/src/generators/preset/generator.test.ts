import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, writeJson } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

import {
  readKeys,
  readManifest,
  readNxJson,
} from '../../testing/generated-json.ts';
import { gitignore } from '../init/files.ts';
import libraryGenerator from '../library/generator.ts';
import { nxVersion } from '../versions.ts';
import presetGenerator from './generator.ts';

/** The files that `nx new` of create-nx-workspace 24.0.6 writes for a third-party preset. */
function nxNewFiles(): Tree {
  const tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
  tree.delete('tsconfig.base.json');
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    version: '0.0.0',
    license: 'MIT',
    scripts: {},
    private: true,
    dependencies: { '@zukhruf/nx': '0.8.29' },
    devDependencies: { nx: '24.1.0', '@nx/workspace': '24.1.0' },
    packageManager: 'npm@12.2.2',
  });
  writeJson(tree, 'nx.json', {
    $schema: './node_modules/nx/schemas/nx-schema.json',
    namedInputs: {
      default: ['{projectRoot}/**/*', 'sharedGlobals'],
      production: ['default'],
      sharedGlobals: [],
    },
  });
  tree.write('.gitignore', '# compiled output\ndist\ntmp\n.claude/worktrees\n');
  tree.write('.editorconfig', '[*.md]\nmax_line_length = off\n');
  writeJson(tree, '.vscode/extensions.json', {
    recommendations: ['nrwl.angular-console'],
  });
  tree.write('README.md', '# Acme\n\nNx Cloud onboarding.\n');
  // `nx g` writes these before it calls a generator named preset.
  tree.write('apps/.gitkeep', '');
  tree.write('libs/.gitkeep', '');
  return tree;
}

test('the preset turns the files of nx new into the root files of the standard', async () => {
  const tree = nxNewFiles();

  await presetGenerator(tree, {
    name: 'acme',
    packageManager: 'npm',
    license: 'MIT',
    copyrightHolder: 'Acme Ltd',
    repository: 'https://github.com/acme/source',
  });

  const packageJson = readManifest(tree, 'package.json');
  assert.equal(packageJson.name, '@acme/source');
  assert.equal(packageJson.packageManager, undefined);
  assert.equal(packageJson.dependencies, undefined);
  assert.equal(packageJson.devDependencies['@zukhruf/nx'], '0.8.29');
  assert.equal(packageJson.devDependencies['@nx/workspace'], undefined);
  assert.equal(packageJson.devDependencies['nx'], nxVersion);
  assert.deepEqual(
    Object.entries(packageJson.devDependencies).filter(
      ([name, version]) => name.startsWith('@nx/') && version !== nxVersion,
    ),
    [],
  );
  assert.equal(tree.read('.gitignore', 'utf-8'), gitignore);
  assert.doesNotMatch(
    tree.read('.editorconfig', 'utf-8') ?? '',
    /max_line_length/,
  );
  assert.deepEqual(readKeys(tree, '.vscode/extensions.json').recommendations, [
    'nrwl.angular-console',
    'esbenp.prettier-vscode',
    'dbaeumer.vscode-eslint',
  ]);
  assert.equal(
    tree.read('README.md', 'utf-8'),
    '# acme\n\nThe commands are in [AGENTS.md](./AGENTS.md).\n',
  );
  const nxJson = readNxJson(tree);
  assert.deepEqual(nxJson.namedInputs.production.slice(-5), [
    { env: 'NODE_ENV' },
    '!{projectRoot}/README.md',
    '!{projectRoot}/CONTEXT.md',
    '!{projectRoot}/CHANGELOG.md',
    '!{projectRoot}/docs/**',
  ]);
  assert.deepEqual(nxJson.namedInputs.sharedGlobals, [
    '{workspaceRoot}/eslint.config.mjs',
    '{workspaceRoot}/tsconfig.base.json',
  ]);
  assert.ok(tree.exists('.husky/pre-commit.ts'));
  assert.equal(tree.exists('apps/.gitkeep'), false);
  assert.equal(tree.exists('libs'), false);
});

test('the preset stops for a package manager other than npm', async () => {
  const tree = nxNewFiles();

  await assert.rejects(
    presetGenerator(tree, {
      name: 'acme',
      packageManager: 'pnpm',
      license: 'MIT',
      copyrightHolder: 'Acme Ltd',
      repository: 'https://github.com/acme/source',
    }),
    /npm workspaces only, not pnpm/,
  );
});

test('a public library generates right after the preset, with the repository the preset was given', async () => {
  const tree = nxNewFiles();
  await presetGenerator(tree, {
    name: 'acme',
    license: 'MIT',
    copyrightHolder: 'Acme Ltd',
    repository: 'https://github.com/acme/source',
  });

  await libraryGenerator(tree, {
    importPath: '@acme/signals',
    visibility: 'public',
    description: 'Signals of a session.',
  });

  assert.deepEqual(readManifest(tree, 'package.json').repository, {
    type: 'git',
    url: 'https://github.com/acme/source',
  });
  assert.deepEqual(
    readManifest(tree, 'packages/signals/package.json').repository,
    {
      type: 'git',
      url: 'https://github.com/acme/source',
      directory: 'packages/signals',
    },
  );
});
