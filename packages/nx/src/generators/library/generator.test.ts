import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson, writeJson } from '@nx/devkit';

import {
  type GeneratedManifest,
  readKeys,
  readManifest,
  readTsconfig,
} from '../../testing/generated-json.ts';
import { generatedFile, generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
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

test('a public Node library with the source condition first in its export map', async () => {
  const tree = workspace();
  updateJson(tree, 'package.json', (json: object) => ({
    ...json,
    license: 'MIT',
  }));

  await libraryGenerator(tree, { ...options, tags: 'layer:island, std:tool' });

  assert.deepEqual(readManifest(tree, 'packages/signals/package.json'), {
    name: '@acme/signals',
    version: '0.1.0',
    description: 'Signals of a session.',
    license: 'MIT',
    repository: {
      type: 'git',
      url: 'https://github.com/acme/source',
      directory: 'packages/signals',
    },
    type: 'module',
    exports: {
      './package.json': './package.json',
      '.': {
        '@acme/source': './src/index.ts',
        types: './dist/index.d.ts',
        import: './dist/index.js',
        default: './dist/index.js',
      },
    },
    files: ['dist', '!dist/spec/**', '!**/*.tsbuildinfo', '!**/*.test.*'],
    publishConfig: { access: 'public' },
  });
  assert.equal(
    Object.keys(
      readManifest(tree, 'packages/signals/package.json').exports['.'],
    )[0],
    '@acme/source',
  );
  assert.deepEqual(readKeys(tree, 'packages/signals/project.json'), {
    name: 'signals',
    $schema: '../../node_modules/nx/schemas/project-schema.json',
    sourceRoot: 'packages/signals/src',
    projectType: 'library',
    tags: ['layer:island', 'std:tool'],
  });
  assert.equal(
    tree.read('packages/signals/src/index.ts', 'utf-8'),
    'export {};\n',
  );
  assert.ok(
    readTsconfig(tree, 'tsconfig.json').references.some(
      (reference: { path: string }) => reference.path === './packages/signals',
    ),
  );
});

test('on the bundler base of init, the library tsconfig resolves and emits as Node does', async () => {
  const tree = workspace();

  await libraryGenerator(tree, options);

  assert.equal(
    readTsconfig(tree, 'tsconfig.base.json').compilerOptions.moduleResolution,
    'Bundler',
  );
  assert.deepEqual(
    readTsconfig(tree, 'packages/signals/tsconfig.lib.json').compilerOptions,
    {
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      emitDeclarationOnly: false,
      rewriteRelativeImportExtensions: true,
      importHelpers: false,
      types: ['node'],
      rootDir: 'src',
      outDir: 'dist',
      tsBuildInfoFile: 'dist/tsconfig.lib.tsbuildinfo',
    },
  );
  const spec = readTsconfig(tree, 'packages/signals/tsconfig.spec.json');
  assert.equal(spec.compilerOptions.module, 'NodeNext');
  assert.equal(spec.compilerOptions.emitDeclarationOnly, true);
  assert.equal(spec.compilerOptions.rewriteRelativeImportExtensions, false);
  assert.deepEqual(spec.references, [{ path: './tsconfig.lib.json' }]);
});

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

test('the library lints its source with the root config and Modern Node, which the root applies to config files only', async () => {
  const tree = workspace();

  await libraryGenerator(tree, options);

  assert.match(
    tree.read('eslint.config.mjs', 'utf-8') ?? '',
    /export const modernNodeRecommended/,
  );
  assert.equal(
    tree.read('packages/signals/eslint.config.mjs', 'utf-8'),
    `import baseConfig, { modernNodeRecommended } from '../../eslint.config.mjs';

export default [...baseConfig, ...modernNodeRecommended];
`,
  );
});

test('a library deeper in the tree imports the root config from its own offset', async () => {
  const tree = workspace();

  await libraryGenerator(tree, { ...options, directory: 'libs/core/signals' });

  assert.match(
    tree.read('libs/core/signals/eslint.config.mjs', 'utf-8') ?? '',
    /from '\.\.\/\.\.\/\.\.\/eslint\.config\.mjs'/,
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

test('a package name outside the workspace scope stops the generator', async () => {
  const tree = workspace();

  await assert.rejects(
    libraryGenerator(tree, { ...options, importPath: '@other/signals' }),
    /is not in the workspace scope @acme/,
  );
  assert.equal(tree.exists('packages/signals/package.json'), false);
});

test('a folder that holds another package stops the generator', async () => {
  const tree = workspace();
  writeJson(tree, 'packages/signals/package.json', { name: '@acme/other' });

  await assert.rejects(
    libraryGenerator(tree, options),
    /packages\/signals already belongs to @acme\/other/,
  );
});

test('on the bundler base, the library adds @types/node to the root for types node, and keeps a version that is there', async () => {
  const fresh = workspace();
  const pinned = workspace();
  updateJson(pinned, 'package.json', (json: GeneratedManifest) => ({
    ...json,
    devDependencies: { ...json.devDependencies, '@types/node': '25.0.0' },
  }));

  await libraryGenerator(fresh, options);
  await libraryGenerator(pinned, options);

  assert.match(
    readManifest(fresh, 'package.json').devDependencies['@types/node'] ?? '',
    /^\^?\d+\.\d+\.\d+$/,
  );
  assert.equal(
    readManifest(pinned, 'package.json').devDependencies['@types/node'],
    '25.0.0',
  );
});

test('on a root with no dependencies, as the preset leaves it, the library adds no empty dependencies', async () => {
  const tree = workspace();
  updateJson(
    tree,
    'package.json',
    ({ dependencies: _, ...json }: GeneratedManifest) => json,
  );

  await libraryGenerator(tree, options);

  assert.equal('dependencies' in readManifest(tree, 'package.json'), false);
});

test('a public library in a workspace with no repository stops the generator', async () => {
  const tree = generatorTree();

  await assert.rejects(
    libraryGenerator(tree, options),
    /A public package needs the repository of the workspace\. Run nx g @zukhruf\/nx:init --repository=/,
  );
  assert.equal(tree.exists('packages/signals/package.json'), false);
});

test('a private library needs no repository', async () => {
  const tree = generatorTree();

  await libraryGenerator(tree, { ...options, visibility: 'private' });

  assert.equal(
    readManifest(tree, 'packages/signals/package.json').repository,
    undefined,
  );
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

test('a service of the web whose volumes another service shares stays, and the person gets the line to add', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replace(
      '    volumes:\n      - ./apps/web',
      '    volumes: &mounts\n      - ./apps/web',
    ),
  );
  const before = generatedFile(tree, 'compose.yml');

  const { warn } = await captureLogs(() =>
    libraryGenerator(tree, { ...options, visibility: 'private' }),
  );

  assert.deepEqual(warn, [
    [
      'compose.yml has no list of volumes of its own in the service web, so a save in packages/signals does not reach it. By hand: add ./packages/signals/src:/workspace/packages/signals/src to its volumes.',
    ],
  ]);
  assert.equal(generatedFile(tree, 'compose.yml'), before);
});
