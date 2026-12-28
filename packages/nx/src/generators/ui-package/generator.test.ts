import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readManifest } from '../../testing/generated-json.ts';
import {
  changes,
  generatedFile,
  generatorTree,
  rootPackageNames,
} from '../../testing/generator-tree.ts';
import { lintManifests } from '../../testing/lint-manifests.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import pairGenerator from '../pair/generator.ts';
import reactAppGenerator from '../react-app/generator.ts';
import { appPackageVersions } from '../versions.ts';
import uiPackageGenerator from './generator.ts';

const options = { directory: 'packages/ui', importPath: '@acme/ui' };

test('a buildable React package with a development export of its source', async () => {
  const tree = generatorTree();

  await uiPackageGenerator(tree, options);

  const manifest = readManifest(tree, 'packages/ui/package.json');
  assert.equal(manifest.name, '@acme/ui');
  assert.equal(manifest.private, true);
  assert.equal(manifest.type, 'module');
  assert.deepEqual(manifest.exports['.'], {
    development: './src/index.ts',
    types: './dist/index.d.ts',
    import: './dist/index.js',
    default: './dist/index.js',
  });
  assert.deepEqual(manifest.dependencies, { react: appPackageVersions.react });
  assert.equal(
    manifest.devDependencies['vite-plugin-dts'],
    appPackageVersions['vite-plugin-dts'],
  );
  // No env of its own: the component test runs under the production of
  // targetDefaults.test, and renders with flushSync, not act().
  assert.deepEqual(manifest.nx.targets.test, { dependsOn: ['...', 'build'] });
  const viteConfig = tree.read('packages/ui/vite.config.ts', 'utf-8') ?? '';
  assert.match(viteConfig, /dts\(/);
  assert.match(viteConfig, /name: '@acme\/ui'/);
  assert.match(viteConfig, /id\.startsWith\('\\0'\)/);
  const eslintConfig =
    tree.read('packages/ui/eslint.config.mjs', 'utf-8') ?? '';
  assert.match(eslintConfig, /^import react from '@zukhruf\/eslint\/react';$/m);
  assert.match(
    eslintConfig,
    /^import tailwind from '@zukhruf\/eslint\/tailwind';$/m,
  );
  assert.match(eslintConfig, /\.\.\.tailwind\]/);
  assert.doesNotMatch(eslintConfig, /configs\['tailwind'\]/);
  assert.doesNotMatch(eslintConfig, /entryPoint/);
  assert.equal(
    tree.read('packages/ui/src/index.ts', 'utf-8'),
    "export { PackageName, packageName } from './package-name.tsx';\n",
  );
  assert.match(
    tree.read('packages/ui/src/package-name.tsx', 'utf-8') ?? '',
    /export function PackageName\(\)/,
  );
  assert.match(
    tree.read('packages/ui/tests/public-api.test.mjs', 'utf-8') ?? '',
    /from '@acme\/ui'/,
  );
  const componentTest =
    tree.read('packages/ui/tests/package-name.test.mjs', 'utf-8') ?? '';
  assert.match(componentTest, /GlobalRegistrator\.register\(\);\n {2}try \{/);
  assert.match(componentTest, /await import\('react-dom\/client'\)/);
  // Production React has no act(); flushSync renders synchronously.
  assert.match(componentTest, /flushSync\(\(\) => root\.render\(/);
  assert.doesNotMatch(componentTest, /\bact\b/);
  assert.match(componentTest, /await import\('@acme\/ui'\)/);
  assert.match(componentTest, /await GlobalRegistrator\.unregister\(\);/);
  assert.partialDeepStrictEqual(manifest.devDependencies, {
    '@happy-dom/global-registrator':
      appPackageVersions['@happy-dom/global-registrator'],
    'react-dom': appPackageVersions['react-dom'],
  });
  assert.ok(!tree.exists('packages/ui/.babelrc'));
  assert.ok(!tree.exists('packages/ui/README.md'));
  const names = new Set(rootPackageNames(tree));
  assert.deepEqual(
    [
      '@babel/core',
      '@babel/preset-react',
      '@swc/core',
      'ajv',
      'vite-plugin-dts',
      'eslint-plugin-better-tailwindcss',
      'eslint-plugin-react',
      'eslint-plugin-react-hooks',
    ].filter((name) => names.has(name)),
    [],
  );
  assert.equal(readManifest(tree, 'package.json').allowScripts.fsevents, false);
});

test('a second run keeps the files of the package', async () => {
  const tree = generatorTree();
  await uiPackageGenerator(tree, options);
  tree.write('packages/ui/src/index.ts', 'export const kept = true;\n');
  const firstRun = changes(tree);

  await uiPackageGenerator(tree, options);

  assert.deepEqual(changes(tree), firstRun);
});

test('a folder outside packages/ stops the generator', async () => {
  await assert.rejects(
    uiPackageGenerator(generatorTree(), {
      ...options,
      directory: 'packages/../outside',
    }),
    /goes under packages\//,
  );
});

test('what ui-package writes lints clean under @zukhruf/eslint', async () => {
  const tree = generatorTree();

  await uiPackageGenerator(tree, options);

  assert.deepEqual(await lintManifests(tree), []);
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

  await uiPackageGenerator(tree, options);
  await uiPackageGenerator(tree, options);

  assert.equal(
    generatedFile(tree, 'compose.yml'),
    before.replace(
      web,
      `${web}      - ./packages/ui/src:/workspace/packages/ui/src\n`,
    ),
  );
});
