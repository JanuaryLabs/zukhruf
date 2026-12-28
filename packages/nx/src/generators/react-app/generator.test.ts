import assert from 'node:assert/strict';
import { posix } from 'node:path';

import { type Tree, getProjects, readJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { sourceFiles } from '../../migrations/workspace.ts';
import {
  readKeys,
  readManifest,
  readNxJson,
  readTsconfig,
} from '../../testing/generated-json.ts';
import {
  generatorTree,
  rootPackageNames,
} from '../../testing/generator-tree.ts';
import { lintManifests } from '../../testing/lint-manifests.ts';
import { lintNodeEnv } from '../../testing/lint-node-env.ts';
import { captureLogs } from '../../testing/logger.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import { appPackageVersions, nxVersion } from '../versions.ts';
import reactAppGenerator from './generator.ts';

test('the entry point is a React Router 8 SPA in data mode', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const main = tree.read('apps/web/src/main.tsx', 'utf-8') ?? '';
  assert.match(main, /import \{ createBrowserRouter \} from 'react-router';/);
  assert.match(main, /import \{ RouterProvider \} from 'react-router\/dom';/);
  assert.ok(!tree.exists('apps/web/react-router.config.ts'));
  assert.ok(!tree.exists('apps/web/src/app/nx-welcome.tsx'));
  assert.ok(!tree.exists('apps/web/src/app/app.module.css'));
  assert.match(
    tree.read('apps/web/src/app/app.tsx', 'utf-8') ?? '',
    /Welcome to web/,
  );
  const packageJson = readManifest(tree, 'apps/web/package.json');
  assert.equal(packageJson.name, '@acme/web');
  assert.deepEqual(packageJson.dependencies, {
    react: appPackageVersions.react,
    'react-dom': appPackageVersions['react-dom'],
    'react-router': appPackageVersions['react-router'],
  });
  assert.equal(packageJson.sideEffects, false);
  assert.deepEqual(packageJson.scripts, {});
});

test('the Vite config, index.html and styles carry no brand', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  assert.ok(!tree.exists('apps/web/vite.config.mts'));
  const viteConfig = tree.read('apps/web/vite.config.ts', 'utf-8') ?? '';
  assert.match(viteConfig, /reactCompilerPreset\(\)/);
  assert.match(viteConfig, /tailwindcss\(\)/);
  assert.match(viteConfig, /compression\(/);
  assert.match(
    viteConfig,
    /API_PROXY_TARGET \?\? 'http:\/\/127\.0\.0\.1:3000'/,
  );
  assert.match(
    viteConfig,
    /cacheDir: '\.\.\/\.\.\/node_modules\/\.vite\/apps\/web'/,
  );
  assert.match(
    viteConfig,
    /exclude: \[\/\\\/dist\\\/\/, \/\\\/node_modules\\\/\/\]/,
  );
  const indexHtml = tree.read('apps/web/index.html', 'utf-8') ?? '';
  assert.match(indexHtml, /<title>web<\/title>/);
  assert.doesNotMatch(indexHtml, /fonts\.googleapis|favicon|theme-color/);
  // The theme script of the standard sets the class before the first paint.
  assert.match(indexHtml, /localStorage\.getItem\('theme'\)/);
  assert.match(indexHtml, /prefers-color-scheme: dark/);
  assert.ok(
    indexHtml.indexOf('<script>') < indexHtml.indexOf('/src/styles.css'),
    'the theme script runs before the stylesheet loads',
  );
  assert.ok(!tree.exists('apps/web/public/favicon.ico'));
  const styles = tree.read('apps/web/src/styles.css', 'utf-8') ?? '';
  assert.match(styles, /@import ['"]tailwindcss['"];/);
  assert.match(styles, /nx-tailwind-sources:start/);
  assert.match(styles, /@custom-variant dark \(&:is\(\.dark, \.dark \*\)\);/);
  assert.doesNotMatch(viteConfig + indexHtml, /[Ff]actory|text2sql/);
});

test('a web app with no backend has no portless target, and no setting of its proxy', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  assert.deepEqual(
    Object.keys(
      readManifest(tree, 'apps/web/package.json').nx.targets,
    ).toSorted(),
    ['dev', 'serve', 'test'],
  );
  assert.equal(readNxJson(tree).targetDefaults.portless, undefined);
});

test('the project config loads the React, React Router and Tailwind lint configs', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/team/web' });

  const eslintConfig =
    tree.read('apps/team/web/eslint.config.mjs', 'utf-8') ?? '';
  assert.match(eslintConfig, /^import react from '@zukhruf\/eslint\/react';$/m);
  assert.match(eslintConfig, /from '\.\.\/\.\.\/\.\.\/eslint\.config\.mjs'/);
  assert.match(eslintConfig, /\.\.\.zukhruf\.configs\['react-router'\]/);
  assert.match(
    eslintConfig,
    /^import tailwind from '@zukhruf\/eslint\/tailwind';$/m,
  );
  assert.match(eslintConfig, /^ {2}\.\.\.tailwind,$/m);
  assert.doesNotMatch(eslintConfig, /configs\['tailwind'\]/);
  assert.doesNotMatch(eslintConfig, /entryPoint/);
  assert.doesNotMatch(eslintConfig, /flat\/react/);
  const names = new Set(rootPackageNames(tree));
  assert.deepEqual(
    [
      '@eslint-react/eslint-plugin',
      'eslint-plugin-better-tailwindcss',
      'eslint-plugin-import',
      'eslint-plugin-jsx-a11y',
      'eslint-plugin-jsx-a11y-x',
      'eslint-plugin-react',
      'eslint-plugin-react-hooks',
      'eslint-plugin-react-you-might-not-need-an-effect',
      '@swc/core',
      '@vitest/ui',
      'react',
      'react-dom',
    ].filter((name) => names.has(name)),
    [],
  );
});

test('tsc --build of the app writes to out-tsc, not to the dist of Vite', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const { compilerOptions } = readTsconfig(tree, 'apps/web/tsconfig.app.json');
  assert.equal(compilerOptions.outDir, 'out-tsc');
  assert.equal(
    compilerOptions.tsBuildInfoFile,
    'out-tsc/tsconfig.app.tsbuildinfo',
  );
});

test('component tests run with Vitest once, in testMode run', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const nxJson = readNxJson(tree);
  const modes = nxJson.plugins.flatMap((entry) =>
    typeof entry === 'object' && entry.plugin === '@nx/vitest'
      ? [entry.options['testMode']]
      : [],
  );
  assert.deepEqual(modes, ['run']);
  assert.deepEqual(
    readManifest(tree, 'apps/web/package.json').nx.targets.test,
    {
      options: { env: { NODE_ENV: 'test' } },
    },
  );
  const spec = readTsconfig(tree, 'apps/web/tsconfig.spec.json');
  assert.ok(
    spec.compilerOptions.types.includes('@testing-library/jest-dom/vitest'),
  );
  assert.ok(!spec.compilerOptions.types.includes('vitest/globals'));
  assert.equal(spec.compilerOptions.jsx, 'react-jsx');
  const seed = tree.read('apps/web/src/app/app.test.tsx', 'utf-8') ?? '';
  assert.match(seed, /render\(<App \/>\)/);
  assert.match(seed, /finally \{\n\s+cleanup\(\);/);
  const { devDependencies } = readManifest(tree, 'package.json');
  assert.equal(devDependencies.vitest, appPackageVersions.vitest);
  assert.equal(
    devDependencies['@vitest/coverage-v8'],
    appPackageVersions['@vitest/coverage-v8'],
  );
});

test('after node-app, the test default has the files of the stack, and no ^build of @nx/vitest', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  await reactAppGenerator(tree, { directory: 'apps/web' });

  assert.deepEqual(readNxJson(tree).targetDefaults.test, {
    options: { env: { NODE_ENV: 'production' } },
    dependsOn: ['generate', '^sdk', '...'],
    inputs: [
      '...',
      '{workspaceRoot}/compose.yml',
      '{workspaceRoot}/.dockerignore',
    ],
  });
});

test('a web app alone gets only the test target default of init', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  assert.deepEqual(readNxJson(tree).targetDefaults.test, {
    options: { env: { NODE_ENV: 'production' } },
    dependsOn: ['generate', '^sdk', '...'],
  });
});

test('a web app alone denies the install script of the fsevents that vite brings', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  // strict-allow-scripts stops npm install on a package with no decision.
  assert.equal(readManifest(tree, 'package.json').allowScripts.fsevents, false);
});

test('Tailwind is wired in nx.json, .prettierrc and the root packages', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const nxJson = readNxJson(tree);
  const sync = '@juristr/nx-tailwind-sync:source-directives';
  assert.deepEqual(nxJson.sync.generatorOptions[sync], {
    additionalStylePaths: ['styles.css'],
  });
  assert.deepEqual(
    (['build', 'dev', 'serve'] as const).filter(
      (target) => !nxJson.targetDefaults[target].syncGenerators.includes(sync),
    ),
    [],
  );
  assert.equal(nxJson.generators['@nx/react'].application.bundler, 'vite');
  assert.equal(
    nxJson.generators['@nx/react'].application.unitTestRunner,
    'none',
  );
  assert.deepEqual(readKeys(tree, '.prettierrc').plugins, [
    '@trivago/prettier-plugin-sort-imports',
    'prettier-plugin-tailwindcss',
  ]);
  const rootPackageJson = readManifest(tree, 'package.json');
  assert.equal(
    rootPackageJson.devDependencies.tailwindcss,
    appPackageVersions.tailwindcss,
  );
  assert.equal(rootPackageJson.devDependencies.vite, appPackageVersions.vite);
  assert.deepEqual(rootPackageJson.overrides['@juristr/nx-tailwind-sync'], {
    '@nx/devkit': nxVersion,
  });
  assert.deepEqual(
    rootPackageNames(tree).filter(
      (name) =>
        (name === 'nx' || name.startsWith('@nx/')) &&
        rootPackageJson.devDependencies[name] !== nxVersion,
    ),
    [],
  );
});

test('the Vitest config gives each test the 300 s test limit of zukhruf', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const viteConfig = tree.read('apps/web/vite.config.ts', 'utf-8') ?? '';
  assert.match(viteConfig, /testTimeout: 300000,/);
});

test('Vite reads the condition under which a library exports its source, before its own', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const viteConfig = tree.read('apps/web/vite.config.ts', 'utf-8') ?? '';
  assert.match(
    viteConfig,
    /^import \{ defaultClientConditions, defineConfig \} from 'vite';$/m,
  );
  assert.match(
    viteConfig,
    /^ {4}resolve: \{\n.*\n {6}conditions: \['@acme\/source', \.\.\.defaultClientConditions\],$/m,
  );
});

test('the dev server is the same with portless and without: it listens on 5173, and sets no socket of its own', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const viteConfig = tree.read('apps/web/vite.config.ts', 'utf-8') ?? '';
  assert.match(viteConfig, /server: \{\n {6}port: 5173,\n {6}allowedHosts:/);
  assert.doesNotMatch(viteConfig, /PORTLESS_URL|process\.env\.PORT\b|hmr:|443/);
});

test('what react-app writes lints clean under @zukhruf/eslint', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  assert.deepEqual(await lintManifests(tree), []);
});

test('the web dev servers run under development and its component tests under test, on the web project only', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const { targets } = readManifest(tree, 'apps/web/package.json').nx;
  assert.deepEqual(
    [targets.dev, targets.serve, targets.test.options],
    [
      { options: { env: { NODE_ENV: 'development' } } },
      { options: { env: { NODE_ENV: 'development' } } },
      { env: { NODE_ENV: 'test' } },
    ],
  );
  // The env of a project target replaces the env of the target default (Nx
  // 24 merges a plain object by replacing it), so these win over the
  // production of targetDefaults.test and .serve, which the backend gets.
  const { targetDefaults } = readNxJson(tree);
  assert.deepEqual(
    [targetDefaults.test.options.env, targetDefaults.serve.options.env],
    [{ NODE_ENV: 'production' }, { NODE_ENV: 'production' }],
  );
  assert.deepEqual(
    readManifest(tree, 'apps/backend/package.json').nx.targets.serve,
    {
      command: 'docker compose up --build --watch backend',
      dependsOn: ['pull-base-image', '...'],
    },
  );
});

test('the code that react-app writes reads no NODE_ENV', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  assert.deepEqual(await lintNodeEnv(tree), []);
});

/** The TypeScript files that no project but the root holds: the root lint reads them (ADR 0035). */
function rootTypeScriptFiles(tree: Tree): string[] {
  const roots = [...getProjects(tree).values()]
    .map(({ root }) => root)
    .filter((root) => root !== '.');
  return sourceFiles(tree).filter(
    (file) =>
      /\.[cm]?tsx?$/.test(file) &&
      !roots.some((root) => file.startsWith(`${root}/`)),
  );
}

/** Whether the tsconfig, or one that it references, lists the file in `files` or `include`. */
function typeChecks(tree: Tree, tsconfig: string, file: string): boolean {
  const { files, include, references } = readJson<{
    files?: string[];
    include?: string[];
    references?: { path: string }[];
  }>(tree, tsconfig);
  const directory = posix.dirname(tsconfig);
  return (
    [...(files ?? []), ...(include ?? [])].some((glob) =>
      posix.matchesGlob(file, posix.join(directory, glob)),
    ) ||
    (references ?? []).some(({ path }) => {
      const target = posix.join(directory, path);
      return typeChecks(
        tree,
        target.endsWith('.json') ? target : `${target}/tsconfig.json`,
        file,
      );
    })
  );
}

test('a tsconfig of the workspace includes each TypeScript file that the root lint reads', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const files = rootTypeScriptFiles(tree);
  assert.ok(files.includes('vitest.config.mts'), files.join(', '));
  assert.deepEqual(
    files.filter((file) => !typeChecks(tree, 'tsconfig.json', file)),
    [],
  );
  assert.deepEqual(readTsconfig(tree, 'tsconfig.json').references[0], {
    path: './tsconfig.scripts.json',
  });
});

// @nx/vitest writes no vitest.config.mts beside one of these
// (configuration.js configurationGeneratorInternal).
void test.each(
  [
    'vitest.config.ts',
    'vite.config.ts',
    'vite.config.mts',
    'vite.config.cts',
    'vitest.workspace.ts',
    'vitest.projects.ts',
  ],
  (config) =>
    test(`a workspace with a root ${config} gets that file in the root tsconfig.scripts.json`, async () => {
      const tree = generatorTree();
      tree.write(config, 'export default {};\n');

      await reactAppGenerator(tree, { directory: 'apps/web' });

      assert.ok(!tree.exists('vitest.config.mts'));
      assert.deepEqual(readTsconfig(tree, 'tsconfig.scripts.json').include, [
        config,
      ]);
    }),
);

test('a workspace whose root Vitest config is no TypeScript file gets no root tsconfig.scripts.json', async () => {
  const tree = generatorTree();
  tree.write('vitest.config.mjs', 'export default {};\n');

  await reactAppGenerator(tree, { directory: 'apps/web' });

  assert.ok(!tree.exists('vitest.config.mts'));
  assert.ok(!tree.exists('tsconfig.scripts.json'));
  assert.deepEqual(
    readTsconfig(tree, 'tsconfig.json').references.map(({ path }) => path),
    ['./.husky', './apps/web'],
  );
});

test('a root tsconfig.scripts.json that excludes vitest.config.mts stays as it is, with a warning', async () => {
  const tree = generatorTree();
  const scripts =
    '{ "include": ["*.mts"], "exclude": ["vitest.config.mts"] }\n';
  tree.write('tsconfig.scripts.json', scripts);

  const { warn } = await captureLogs(() =>
    reactAppGenerator(tree, { directory: 'apps/web' }),
  );

  assert.equal(tree.read('tsconfig.scripts.json', 'utf8'), scripts);
  assert.ok(
    warn
      .flat()
      .some((message) =>
        String(message).includes(
          'the "exclude" of tsconfig.scripts.json names vitest.config.mts',
        ),
      ),
  );
});
