import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson, writeJson } from '@nx/devkit';

import { readManifest, readTsconfig } from '../../testing/generated-json.ts';
import { generatedFile, generatorTree } from '../../testing/generator-tree.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import pairGenerator from '../pair/generator.ts';
import reactAppGenerator from '../react-app/generator.ts';
import libraryGenerator from './generator.ts';

const options = {
  importPath: '@acme/signals',
  visibility: 'public',
  description: 'Signals of a session.',
} as const;

function workspace() {
  const tree = generatorTree();
  updateJson(tree, 'package.json', (json: object) => ({
    ...json,
    repository: { type: 'git', url: 'https://github.com/acme/source' },
  }));
  return tree;
}

test('on a NodeNext base, as in zukhruf and elt, the library tsconfig adds no compiler option', async () => {
  const tree = workspace();
  writeJson(tree, 'tsconfig.base.json', {
    compilerOptions: {
      module: 'NodeNext',
      rewriteRelativeImportExtensions: true,
      types: ['node'],
    },
  });

  await libraryGenerator(tree, options);

  assert.deepEqual(
    readTsconfig(tree, 'packages/signals/tsconfig.lib.json').compilerOptions,
    {
      rootDir: 'src',
      outDir: 'dist',
      tsBuildInfoFile: 'dist/tsconfig.lib.tsbuildinfo',
    },
  );
});

test('the folder of a package on paper keeps its eslint.config.mjs', async () => {
  const tree = workspace();
  const own = "export default [{ ignores: ['fixtures/**'] }];\n";
  tree.write('packages/signals/eslint.config.mjs', own);

  await libraryGenerator(tree, options);

  assert.equal(tree.read('packages/signals/eslint.config.mjs', 'utf-8'), own);
});

test('a private library is private and has no publishConfig', async () => {
  const tree = workspace();

  await libraryGenerator(tree, { ...options, visibility: 'private' });

  const manifest = readManifest(tree, 'packages/signals/package.json');
  assert.equal(manifest.private, true);
  assert.equal(manifest.publishConfig, undefined);
});

test('the folder of a package on paper keeps its README and its source', async () => {
  const tree = workspace();
  tree.write('packages/signals/README.md', '# On paper\n');
  tree.write('packages/signals/src/index.ts', "export const a = 'a';\n");

  await libraryGenerator(tree, options);

  assert.equal(
    tree.read('packages/signals/README.md', 'utf-8'),
    '# On paper\n',
  );
  assert.equal(
    tree.read('packages/signals/src/index.ts', 'utf-8'),
    "export const a = 'a';\n",
  );
});

test('a second run keeps the package as it is', async () => {
  const tree = workspace();
  await libraryGenerator(tree, options);
  updateJson(tree, 'packages/signals/package.json', (json: object) => ({
    ...json,
    version: '0.8.0',
  }));

  await libraryGenerator(tree, options);

  assert.equal(
    readManifest(tree, 'packages/signals/package.json').version,
    '0.8.0',
  );
  assert.equal(
    readTsconfig(tree, 'tsconfig.json').references.filter(
      (reference: { path: string }) => reference.path === './packages/signals',
    ).length,
    1,
  );
});

test('a folder that holds another package stops the generator', async () => {
  const tree = workspace();
  writeJson(tree, 'packages/signals/package.json', { name: '@acme/other' });

  await assert.rejects(
    libraryGenerator(tree, options),
    /packages\/signals already belongs to @acme\/other/,
  );
});

test('a public library in a workspace with no repository stops the generator', async () => {
  const tree = generatorTree();

  await assert.rejects(
    libraryGenerator(tree, options),
    /A public package needs the repository of the workspace\. Run nx g @zukhruf\/nx:init --repository=/,
  );
  assert.equal(tree.exists('packages/signals/package.json'), false);
});

test('the service of a paired web app gets the src of the new package, and keeps what a person wrote', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  const web = '      - ./apps/web:/workspace/apps/web # mine\n';
  const before = generatedFile(tree, 'compose.yml').replace(
    '      - ./apps/web:/workspace/apps/web\n',
    web,
  );
  tree.write('compose.yml', before);

  await libraryGenerator(tree, { ...options, visibility: 'private' });
  await libraryGenerator(tree, { ...options, visibility: 'private' });

  assert.equal(
    generatedFile(tree, 'compose.yml'),
    before.replace(
      web,
      `${web}      - ./packages/signals/src:/workspace/packages/signals/src\n`,
    ),
  );
});
