import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, symlink } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  type NxJsonConfiguration,
  type Tree,
  parseJson,
  readJson,
  readJsonFile,
  writeJson,
} from '@nx/devkit';
import * as ts from 'typescript';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import {
  type GeneratedManifest,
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
import prismaGenerator from '../prisma/generator.ts';
import { appPackageVersions, nxVersion, zukhrufVersion } from '../versions.ts';
import { clientManifest, clientTsconfig } from './client/package.ts';
import nodeAppGenerator from './generator.ts';
import { createRequireBanner } from './server-build/esbuild/esbuild.ts';

/** The file that node-app wrote at `path`. */
function generatedFile(tree: Tree, path: string): string {
  const content = tree.read(path, 'utf-8');
  if (content === null) throw new Error(`node-app wrote no ${path}`);
  return content;
}

test('writes the Hono boot files and removes the scaffolding of @nx/node', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const server = tree.read('apps/backend/src/server.ts', 'utf-8') ?? '';
  assert.match(
    server,
    /^#!\/usr\/bin\/env node\n\/\/ @nx-target-name: serve\nimport '\.\/startup\.ts';/,
  );
  assert.match(server, /createTerminus\(/);
  assert.match(server, /await flushLogs\(\)/);
  assert.match(
    tree.read('apps/backend/src/startup.ts', 'utf-8') ?? '',
    /^import '\.\/env\.ts';/,
  );
  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  assert.match(app, /app\.basePath\('\/api'\)/);
  assert.match(app, /import\('\.\/routes\/healthz\.route\.ts'\)/);
  assert.doesNotMatch(app, /ui\.route\.ts/);
  const logging = tree.read('apps/backend/src/logging.ts', 'utf-8') ?? '';
  assert.match(logging, /service: 'backend'/);
  assert.ok(!tree.exists('apps/backend/src/main.ts'), 'main.ts of @nx/node');
  assert.ok(!tree.exists('apps/backend/src/assets/.gitkeep'));
  assert.ok(!tree.exists('.vscode/launch.json'), 'launch.json of @nx/node');
});

test('a crash ends the server through the drain of terminus and exits 1: each crash handler records it, and onShutdown throws it', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const server = tree.read('apps/backend/src/server.ts', 'utf-8') ?? '';
  assert.match(server, /^const crashed = new AbortController\(\);$/m);
  assert.match(
    server,
    /async onShutdown\(\) \{\n {4}crashed\.signal\.throwIfAborted\(\);\n {2}\},\n {2}useExit0: true,/,
  );
  assert.match(
    server,
    /process\.on\('uncaughtException', \(error\) => \{\n.*\n {2}crashed\.abort\(error\);\n {2}process\.kill\(process\.pid, 'SIGTERM'\);/,
  );
  assert.match(
    server,
    /process\.on\('unhandledRejection', \(reason\) => \{\n.*\n {2}crashed\.abort\(reason\);\n {2}process\.kill\(process\.pid, 'SIGTERM'\);/,
  );
});

test('the app sends no Server-Timing header: app.ts has no timing() of hono/timing (#6008)', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  assert.doesNotMatch(app, /hono\/timing|timing\(/);
});

test('the health route reports the commit of the image from BUILD_SHA', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    tree.read('apps/backend/src/env.ts', 'utf-8') ?? '',
    /BUILD_SHA: z\.string\(\)\.min\(1\)\.optional\(\),/,
  );
  assert.match(
    tree.read('apps/backend/src/routes/healthz.route.ts', 'utf-8') ?? '',
    /c\.json\(\{ status: 'ok', sha: process\.env\.BUILD_SHA \?\? null \}\)/,
  );
  assert.match(
    tree.read('apps/backend/src/app.test.ts', 'utf-8') ?? '',
    /\{ status: 'ok', sha: null \}/,
  );
  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  const runtime = dockerfile.slice(
    dockerfile.indexOf('FROM node:lts-alpine AS runtime'),
  );
  assert.match(runtime, /^ARG BUILD_SHA$/m);
  assert.match(
    runtime,
    /^ENV NODE_ENV=production HOST=0\.0\.0\.0 PORT=3000 BUILD_SHA=\$BUILD_SHA$/m,
  );
  assert.equal(
    readManifest(tree, 'apps/backend/package.json').nx.targets['docker:build']
      .command,
    'docker build --file apps/backend/Dockerfile --build-arg BUILD_SHA=$(git rev-parse HEAD) --tag acme-backend .',
  );
});

test('a VS Code launch configuration that is there stays', async () => {
  const tree = generatorTree();
  const launchJson = '{ "configurations": [] }\n';
  tree.write('.vscode/launch.json', launchJson);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(tree.read('.vscode/launch.json', 'utf-8'), launchJson);
});

test('the build is one ESM esbuild bundle with each npm package external', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { targets } = readManifest(tree, 'apps/backend/package.json').nx;
  assert.equal(targets.build.executor, '@nx/esbuild:esbuild');
  assert.deepEqual(targets.build.options, {
    platform: 'node',
    target: 'esnext',
    bundle: true,
    format: ['esm'],
    main: 'apps/backend/src/server.ts',
    tsConfig: 'apps/backend/tsconfig.app.json',
    outputPath: 'apps/backend/dist',
    assets: [],
    declaration: false,
    sourcemap: true,
    esbuildOptions: { banner: { js: createRequireBanner } },
  });
  assert.equal(targets.build.configurations.development.skipTypeCheck, true);
  assert.deepEqual(targets.serve, {
    dependsOn: ['^build'],
    options: { env: { NODE_ENV: 'production', NODE_NO_WARNINGS: '1' } },
  });
  assert.equal(
    typeof targets['prune-lockfile'],
    'object',
    'prune-lockfile stays',
  );
  assert.equal(targets['copy-workspace-modules'], undefined);
  assert.equal(targets.prune, undefined);
  // The format, lint and test areas infer these.
  assert.equal(targets.format, undefined);
  assert.equal(targets.test, undefined);
  assert.ok(!tree.exists('apps/backend/project.json'));
});

test('the tsconfigs keep type-check output out of dist', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const app = readTsconfig(tree, 'apps/backend/tsconfig.app.json');
  assert.deepEqual(app.compilerOptions, {
    outDir: 'out-tsc',
    rootDir: 'src',
    tsBuildInfoFile: 'out-tsc/tsconfig.app.tsbuildinfo',
    types: ['node'],
  });
  assert.deepEqual(app.exclude, ['src/**/*.test.ts', 'src/testing/**']);
  assert.deepEqual(
    readTsconfig(tree, 'apps/backend/tsconfig.test.json').include,
    ['src/**/*.test.ts', 'src/testing/**/*.ts'],
  );
  assert.deepEqual(
    readTsconfig(tree, 'apps/backend/tsconfig.json').references,
    [
      { path: './tsconfig.app.json' },
      { path: './tsconfig.test.json' },
      { path: './tsconfig.scripts.json' },
    ],
  );
});

test('sdk-it.config.ts and openapi.ts are type-checked by tsconfig.scripts.json, not by the default project of typed lint', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.ok(tree.exists('apps/backend/sdk-it.config.ts'));
  assert.ok(tree.exists('apps/backend/openapi.ts'));
  const scripts = readTsconfig(tree, 'apps/backend/tsconfig.scripts.json');
  assert.deepEqual(scripts.include, ['openapi.ts', 'sdk-it.config.ts']);
  assert.match(scripts.compilerOptions.outDir, /^out-tsc\//);
  assert.match(scripts.compilerOptions.tsBuildInfoFile, /^out-tsc\//);
  assert.ok(
    readTsconfig(tree, 'apps/backend/tsconfig.json').references.some(
      (reference: { path: string }) =>
        reference.path === './tsconfig.scripts.json',
    ),
  );
  assert.deepEqual(
    ['eslint.config.mjs', 'apps/backend/eslint.config.mjs'].filter((config) =>
      generatedFile(tree, config).includes('allowDefaultProject'),
    ),
    [],
  );
});

test('the manifest and the portless domain come from the app and the workspace scope', async () => {
  const tree = generatorTree('@meddit/source');

  await nodeAppGenerator(tree, { directory: 'apps/backend', port: 8080 });

  const packageJson = readManifest(tree, 'apps/backend/package.json');
  assert.equal(packageJson.name, '@meddit/backend');
  assert.equal(packageJson.type, 'module');
  // @zukhruf/eslint reads it to tell a bundled app from a library.
  assert.equal(packageJson.nx.projectType, 'application');
  assert.deepEqual(packageJson.dependencies, {
    '@godaddy/terminus': appPackageVersions['@godaddy/terminus'],
    '@hono/node-server': appPackageVersions['@hono/node-server'],
    '@sdk-it/hono': appPackageVersions['@sdk-it/hono'],
    '@zukhruf/evlog': zukhrufVersion,
    evlog: appPackageVersions.evlog,
    hono: appPackageVersions.hono,
    zod: appPackageVersions.zod,
  });
  assert.deepEqual(packageJson.devDependencies, {
    '@zukhruf/process': zukhrufVersion,
  });
  assert.equal(
    packageJson.nx.targets.portless.command,
    'portless --name backend.meddit --app-port 8080 -- nx run @meddit/backend:serve --output-style=stream-without-prefixes',
  );
  assert.match(
    tree.read('apps/backend/.env.example', 'utf-8') ?? '',
    /^PORT=8080$/m,
  );
  assert.match(
    tree.read('apps/backend/src/env.ts', 'utf-8') ?? '',
    /default\('8080'\)/,
  );
  assert.match(
    tree.read('apps/backend/Dockerfile', 'utf-8') ?? '',
    /^EXPOSE 8080$/m,
  );
});

test('a root package name with no scope stops the generator', async () => {
  const tree = generatorTree('acme');

  await assert.rejects(
    nodeAppGenerator(tree, { directory: 'apps/backend' }),
    /"acme" has no scope/,
  );
});

test('the root gets the build tools at their versions, one Nx version and no swc', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { devDependencies, allowScripts } = readManifest(tree, 'package.json');
  assert.equal(devDependencies.esbuild, appPackageVersions.esbuild);
  assert.equal(
    devDependencies['@sdk-it/cli'],
    appPackageVersions['@sdk-it/cli'],
  );
  assert.equal(allowScripts.esbuild, true);
  const names = rootPackageNames(tree);
  assert.deepEqual(
    names.filter(
      (name) =>
        (name === 'nx' || name.startsWith('@nx/')) &&
        devDependencies[name] !== nxVersion,
    ),
    [],
  );
  assert.deepEqual(
    names.filter((name) => name.startsWith('@swc/')),
    [],
  );
  assert.equal(devDependencies['@nx/node'], nxVersion);
});

test('a root package that was there keeps its version', async () => {
  const tree = generatorTree();
  tree.write(
    'package.json',
    JSON.stringify({
      name: '@acme/source',
      devDependencies: { esbuild: '0.27.0' },
      allowScripts: { esbuild: false },
    }),
  );

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { devDependencies, allowScripts } = readManifest(tree, 'package.json');
  assert.equal(devDependencies.esbuild, '0.27.0');
  assert.equal(allowScripts.esbuild, false);
});

test('the root pins the hono of the backend, so npm installs one copy of its types (#7272)', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const backend = readManifest(tree, 'apps/backend/package.json');
  assert.equal(
    readManifest(tree, 'package.json').devDependencies.hono,
    backend.dependencies.hono,
  );
});

test('a root that pins hono keeps its version', async () => {
  const tree = generatorTree();
  tree.write(
    'package.json',
    JSON.stringify({
      name: '@acme/source',
      devDependencies: { hono: '4.13.0' },
    }),
  );

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(
    readManifest(tree, 'package.json').devDependencies.hono,
    '4.13.0',
  );
});

test('a repo with only a backend installs no React, Vite, Vitest or Tailwind', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(
    rootPackageNames(tree).filter((name) =>
      /react|vite|tailwind|testing-library|happy-dom|@juristr/.test(name),
    ),
    [],
  );
  const nxJson = readNxJson(tree);
  assert.doesNotMatch(JSON.stringify(nxJson), /tailwind|@nx\/react|vitest/);
  assert.deepEqual(readKeys(tree, '.prettierrc').plugins, [
    '@trivago/prettier-plugin-sort-imports',
  ]);
});

test('the .env.example is the generator’s, and a .env that is there stays', async () => {
  const tree = generatorTree();
  tree.write('apps/backend/.env', 'PORT=1\n');

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const example = tree.read('apps/backend/.env.example', 'utf-8') ?? '';
  assert.match(example, /^PORT=3000$/m);
  assert.match(example, /^HOST=127\.0\.0\.1$/m);
  assert.match(example, /^ALLOWED_ORIGINS=$/m);
  assert.match(example, /^LOG_DIR=\.evlog\/logs\/backend$/m);
  assert.match(example, /^LOG_PRETTY=true$/m);
  assert.match(example, /^# .+\nNODE_ENV=production$/m);
  assert.equal(tree.read('apps/backend/.env', 'utf-8'), 'PORT=1\n');
});

test('a missing .env starts as the example', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(
    tree.read('apps/backend/.env', 'utf-8'),
    tree.read('apps/backend/.env.example', 'utf-8'),
  );
});

test('a nested directory gets its paths right', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/team/backend' });

  const eslintConfig =
    tree.read('apps/team/backend/eslint.config.mjs', 'utf-8') ?? '';
  assert.match(eslintConfig, /from '\.\.\/\.\.\/\.\.\/eslint\.config\.mjs'/);
  assert.match(eslintConfig, /\.\.\.zukhruf\.configs\['hono'\]/);
  assert.match(eslintConfig, /\.\.\.modernNodeRecommended/);
  assert.match(eslintConfig, /startupFile: 'src\/env\.ts'/);
  assert.doesNotMatch(eslintConfig, /allowDefaultProject/);
  assert.equal(
    readTsconfig(tree, 'apps/team/backend/tsconfig.app.json').extends,
    '../../../tsconfig.base.json',
  );
  assert.equal(
    readManifest(tree, 'apps/team/backend/package.json').nx.targets.build
      .options.main,
    'apps/team/backend/src/server.ts',
  );
});

test('each app gets an sdk-it client package with a committed stub', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const config = tree.read('apps/backend/sdk-it.config.ts', 'utf-8') ?? '';
  assert.match(config, /^import openapi from '\.\/openapi\.ts';$/m);
  assert.match(config, /name: 'backend'/);
  assert.match(config, /packageName: '@acme\/backend-client'/);
  assert.match(
    tree.read('apps/backend/openapi.ts', 'utf-8') ?? '',
    /tsconfig: new URL\('\.\/tsconfig\.app\.json', import\.meta\.url\)/,
  );
  assert.equal(
    tree.read('apps/backend/.sdk-it/package.json', 'utf-8'),
    clientManifest('@acme/backend-client', '@acme/backend'),
  );
  assert.equal(
    tree.read('apps/backend/.sdk-it/tsconfig.json', 'utf-8'),
    clientTsconfig('../../'),
  );
  assert.ok(
    readManifest(tree, 'package.json').workspaces.includes(
      'apps/backend/.sdk-it',
    ),
  );
  const gitignore = tree.read('.gitignore', 'utf-8') ?? '';
  assert.match(gitignore, /^\*\*\/\.sdk-it\/\*$/m);
  assert.match(gitignore, /^!\*\*\/\.sdk-it\/package\.json$/m);
  assert.match(tree.read('.prettierignore', 'utf-8') ?? '', /^\.sdk-it$/m);
});

test('a client stub that was edited by hand stays', async () => {
  const tree = generatorTree();
  const stub = '{\n  "name": "custom"\n}\n';
  tree.write('apps/backend/.sdk-it/package.json', stub);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(tree.read('apps/backend/.sdk-it/package.json', 'utf-8'), stub);
});

// The pinned sdk-it runs the sdk target of a new app on disk: the app and the
// base tsconfig that node-app and init write, with the packages that the app,
// its sdk-it config and the generated client import linked from this repo
// (#7749).
test('the sdk target of a new app generates its client and writes the committed stub back unchanged', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const files: Record<string, string> = {};
  for (const change of tree.listChanges()) {
    if (
      change.type !== 'DELETE' &&
      (change.path.startsWith('apps/backend/') ||
        change.path === 'tsconfig.base.json')
    ) {
      files[change.path] = change.content?.toString() ?? '';
    }
  }
  const stub = generatedFile(tree, 'apps/backend/.sdk-it/package.json');
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  await linkPackages(folder.path, [
    '@sdk-it/cli',
    '@sdk-it/hono',
    '@sdk-it/openapi',
    '@types/node',
    'fast-content-type-parse',
    'hono',
    'zod',
  ]);
  const { command, options } =
    parseJson<GeneratedManifest>(stub).nx.targets.sdk;
  const [program, ...args] = command.split(' ');
  assert.equal(program, 'sdk-it');
  const cli = join(folder.path, 'node_modules/@sdk-it/cli');
  const { bin } = readJsonFile<{ bin: { 'sdk-it': string } }>(
    join(cli, 'package.json'),
  );
  const client = join(folder.path, 'apps/backend/.sdk-it');

  const run = await new Command(
    process.execPath,
    [join(cli, bin['sdk-it']), ...args],
    {
      env: options.env,
      clock: globalThis,
      cwd: options.cwd.replace('{projectRoot}', client),
    },
  ).run();

  assert.equal(run.exitCode, 0, `${run.stdout}\n${run.stderr}`);
  assert.ok((await readdir(join(client, 'dist/api'))).includes('health.js'));
  assert.equal(await readFile(join(client, 'package.json'), 'utf8'), stub);
});

test('a second app adds no line and no workspace twice', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await nodeAppGenerator(tree, { directory: 'apps/billing' });

  const gitignore = tree.read('.gitignore', 'utf-8') ?? '';
  assert.equal(
    gitignore.split('\n').filter((line) => line === '**/.sdk-it/*').length,
    1,
  );
  const { workspaces } = readManifest(tree, 'package.json');
  assert.equal(
    workspaces.filter((entry: string) => entry === 'apps/backend/.sdk-it')
      .length,
    1,
  );
  assert.ok(workspaces.includes('apps/billing/.sdk-it'));
});

test('the Dockerfile builds on the LTS image with the latest npm', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  assert.match(dockerfile, /^# @zukhruf\/nx:node-app writes this file/m);
  assert.match(dockerfile, /^FROM node:lts-alpine AS build$/m);
  assert.equal(dockerfile.split('RUN npm install -g npm@latest\n').length, 3);
  assert.match(dockerfile, /--projects @acme\/backend \\\n/);
  assert.match(dockerfile, /npx nx run @acme\/backend:prune-lockfile/);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(
    dockerfile,
    /CMD \["node", "--enable-source-maps", "apps\/backend\/dist\/server\.js"\]/,
  );
  assert.ok(tree.exists('.dockerignore'));
  assert.deepEqual(
    readManifest(tree, 'apps/backend/package.json').nx.targets['docker:run'],
    { command: 'docker run --rm --publish 3000:3000 acme-backend' },
  );
});

test('the build stage installs from the lockfile and the manifest of each workspace before it copies the tree', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    ...readManifest(tree, 'package.json'),
    workspaces: ['apps/*', 'libs/*/'],
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  const build = dockerfile.slice(0, dockerfile.indexOf(' AS runtime'));
  assert.match(build, /^# syntax=docker\/dockerfile:1\n/);
  const steps = build.split('\n').filter((line) => /^(?:COPY|RUN) /.test(line));
  assert.deepEqual(steps.slice(1, 5), [
    'COPY package-lock.json package.json .npmrc ./',
    'COPY --parents apps/*/package.json libs/*/package.json apps/backend/.sdk-it/package.json ./',
    'RUN npm ci --ignore-scripts',
    'COPY . .',
  ]);
});

test('a .dockerignore that is there stays', async () => {
  const tree = generatorTree();
  tree.write('.dockerignore', 'custom\n');

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(tree.read('.dockerignore', 'utf-8'), 'custom\n');
});

test('nx.json gets the esbuild default with the generated-source rule of init', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { targetDefaults, namedInputs, generators } = readNxJson(tree);
  assert.deepEqual(targetDefaults['@nx/esbuild:esbuild'], {
    cache: true,
    dependsOn: ['^build', 'generate', '^sdk', '...'],
    inputs: [
      'production',
      '^production',
      {
        json: '{workspaceRoot}/tsconfig.json',
        fields: ['extends', 'files', 'include'],
      },
      { dependentTasksOutputFiles: '**/*', transitive: true },
      '...',
      { dependentTasksOutputFiles: '**/*.ts' },
    ],
  });
  assert.deepEqual(targetDefaults.test.dependsOn, ['generate', '^sdk', '...']);
  assert.ok(
    namedInputs.production.includes(
      '!{projectRoot}/sdk-it.config.{js,ts,mjs,mts}',
    ),
  );
  assert.equal(generators['@nx/node'].application.bundler, 'esbuild');
  assert.equal(generators['@nx/node'].application.unitTestRunner, 'none');
});

test('the portless target starts the proxy unprivileged on HTTPS, with no TLD', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(readNxJson(tree).targetDefaults.portless, {
    options: { env: { PORTLESS_UNPRIVILEGED: '1', PORTLESS_HTTPS: '1' } },
  });
});

test('a portless proxy env that is there keeps its values', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    targetDefaults: {
      portless: {
        options: {
          env: {
            PORTLESS_TLD: 'dev.example.com,localhost',
            PORTLESS_HTTPS: '0',
          },
        },
      },
    },
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(readNxJson(tree).targetDefaults.portless.options.env, {
    PORTLESS_TLD: 'dev.example.com,localhost',
    PORTLESS_HTTPS: '0',
    PORTLESS_UNPRIVILEGED: '1',
  });
});

test('a generator default that is there keeps its value and its place', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    generators: {
      '@nx/node': { application: { docker: true, linter: 'none' } },
    },
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const options = Object.entries(
    readNxJson(tree).generators['@nx/node'].application,
  );
  assert.deepEqual(options.slice(0, 2), [
    ['docker', true],
    ['linter', 'none'],
  ]);
});

test('what node-app writes lints clean under @zukhruf/eslint', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(await lintManifests(tree), []);
});

test('the server binds HOST, which env.ts requires, with no default in code', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    tree.read('apps/backend/src/env.ts', 'utf-8') ?? '',
    /^ {2}HOST: z\.string\(\)\.min\(1\),$/m,
  );
  const server = tree.read('apps/backend/src/server.ts', 'utf-8') ?? '';
  assert.match(server, /^const hostname = process\.env\.HOST;$/m);
  assert.match(server, /serve\(\{ fetch: app\.fetch, port, hostname \}/);
  assert.match(
    tree.read('apps/backend/.env', 'utf-8') ?? '',
    /^HOST=127\.0\.0\.1$/m,
  );
  assert.match(
    tree.read('apps/backend/Dockerfile', 'utf-8') ?? '',
    / HOST=0\.0\.0\.0 /,
  );
});

test('CORS allows only the origins of ALLOWED_ORIGINS, and reflects no other', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  // A request with no Origin returns before ALLOWED_ORIGINS is read: CI runs
  // the app test with no .env, where it is unset (meddit a79dc5c).
  assert.match(
    app,
    /cors\(\{\n\s+origin: \(origin\) => \{\n(?:\s+\/\/.*\n)*\s+if \(!origin\) return '';\n\s+const allowed = process\.env\.ALLOWED_ORIGINS\.split\(','\);\n\s+return allowed\.map\(\(entry\) => entry\.trim\(\)\)\.includes\(origin\)\n\s+\? origin\n\s+: '';\n\s+\},\n\s+credentials: true,/,
  );
  assert.doesNotMatch(app, /return origin;/);
});

test('a 500 answers with a fixed body, and the error goes only to the log', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  const fallback = app.slice(
    app.lastIndexOf('// The log has the error; the response never carries it.'),
  );
  assert.match(
    fallback,
    /^\/\/ The log has the error; the response never carries it\.\n\s+return c\.json\(\n\s+\{\n\s+error: 'Internal Server Error',\n\s+cause: \{ code: 'api\/internal', detail: 'Unexpected error' \},\n\s+\},\n\s+500,\n\s+\);/,
  );
  assert.doesNotMatch(app, /String\(error\)/);
  // The evlog middleware logs c.error; a log call in onError would add a
  // second copy of the error, or a cause and a requestLogs entry beside it.
  assert.doesNotMatch(app, /c\.get\('log'\)/);
});

// The wide event of one request to the app and logging modules that node-app
// writes, run in a child process on the packages they import, @zukhruf/evlog
// from its source: a probe route throws `thrown`, an expression with
// HTTPException in scope, and the event is read back from the log file in
// LOG_DIR. NODE_ENV is production, as the generated serve and image set it
// (ADR 0016), so evlog keeps whole stacks. The probe prints the X-Request-Id
// of the response.
async function wideEventOfThrow(
  thrown: string,
): Promise<{ event: Record<string, unknown>; requestId: string }> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const written = (path: string) => generatedFile(tree, `apps/backend/${path}`);
  const files = {
    'package.json': written('package.json'),
    'src/app.ts': written('src/app.ts'),
    'src/logging.ts': written('src/logging.ts'),
    'src/routes/healthz.route.ts': written('src/routes/healthz.route.ts'),
    'probe.ts': `import { HTTPException } from 'hono/http-exception';

import app from './src/app.ts';
import { flushLogs } from './src/logging.ts';

app.get('/api/probe', () => {
  throw ${thrown};
});
const response = await app.request('/api/probe');
await flushLogs();
process.stdout.write(response.headers.get('x-request-id') ?? '');
`,
  };
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  await linkPackages(folder.path, [
    '@zukhruf/evlog',
    'evlog',
    'hono',
    '@sdk-it/hono',
  ]);
  const logDir = join(folder.path, 'logs');

  const run = await new Command(
    process.execPath,
    ['--conditions=@zukhruf/source', 'probe.ts'],
    {
      env: {
        LOG_DIR: logDir,
        NODE_ENV: 'production',
        DEPLOYMENT_ENVIRONMENT: 'test',
        BUILD_SHA: 'c0ffee',
      },
      clock: globalThis,
      cwd: folder.path,
    },
  ).run();

  assert.equal(run.exitCode, 0, run.stderr);
  return { event: await onlyEvent(logDir), requestId: run.stdout };
}

/** The one event in the log files of `logDir`. */
async function onlyEvent(logDir: string): Promise<Record<string, unknown>> {
  const events: unknown[] = [];
  // The drain also writes a .gitignore beside its .jsonl files.
  const logFiles = (await readdir(logDir)).filter((file) =>
    file.endsWith('.jsonl'),
  );
  for (const file of logFiles) {
    for (const line of (await readFile(join(logDir, file), 'utf8')).split(
      '\n',
    )) {
      if (line !== '') events.push(JSON.parse(line));
    }
  }
  assert.equal(events.length, 1, JSON.stringify(events));
  const [event] = events;
  if (typeof event !== 'object' || event === null) {
    throw new TypeError(`The log has no event: ${JSON.stringify(events)}`);
  }
  return { ...event };
}

/**
 * Links each package into `folder`'s node_modules from where this test
 * resolves it, as npm installs it: @zukhruf/evlog is the workspace package.
 */
async function linkPackages(folder: string, names: string[]): Promise<void> {
  for (const name of names) {
    const manifest = findPackageJSON(name, import.meta.url);
    if (manifest === undefined) throw new Error(`${name} is not installed`);
    const link = join(folder, 'node_modules', name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(dirname(manifest), link);
  }
}

test('a thrown 4xx logs at warn, its error with no stack, and nothing beside it', async () => {
  const { event } = await wideEventOfThrow(
    "new HTTPException(422, { message: 'The dose is not a number', cause: { code: 'api/invalid-dose' } })",
  );

  assert.equal(event['level'], 'warn');
  assert.equal(event['status'], 422);
  assert.deepEqual(event['error'], {
    name: 'Error',
    message: 'The dose is not a number',
    status: 422,
    cause: { code: 'api/invalid-dose' },
  });
  assert.equal(event['cause'], undefined);
  assert.equal(event['requestLogs'], undefined);
});

test('a thrown 500 logs at error, its error with the stack', async () => {
  const { event } = await wideEventOfThrow("new Error('The pool is closed')");

  assert.equal(event['level'], 'error');
  assert.equal(event['status'], 500);
  assert.partialDeepStrictEqual(event['error'], {
    message: 'The pool is closed',
  });
  assert.match(
    String(Reflect.get(Object(event['error']), 'stack')),
    /^Error: The pool is closed\n\s+at /,
  );
});

test('the wide event names the route that answered, not the middleware that logs it', async () => {
  const { event } = await wideEventOfThrow("new Error('The pool is closed')");

  assert.equal(event['route'], '/api/probe');
});

test('the X-Request-Id of the response finds the wide event', async () => {
  const { event, requestId } = await wideEventOfThrow(
    "new Error('The pool is closed')",
  );

  assert.notEqual(requestId, '');
  assert.equal(event['requestId'], requestId);
});

test('each wide event names the deployment environment and the commit, from DEPLOYMENT_ENVIRONMENT and BUILD_SHA', async () => {
  const { event } = await wideEventOfThrow("new Error('The pool is closed')");

  assert.equal(event['environment'], 'test');
  assert.equal(event['commitHash'], 'c0ffee');
});

test('each wide event has the commit as its version, which evlog gives an error tracker as the release', async () => {
  const { event } = await wideEventOfThrow("new Error('The pool is closed')");

  assert.equal(event['version'], 'c0ffee');
});

test('a warning of the process is an event of the log with its code, and with NODE_NO_WARNINGS, which serve and the image set, the only line on stderr', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const written = (path: string) => generatedFile(tree, `apps/backend/${path}`);
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files: {
      'package.json': written('package.json'),
      'src/logging.ts': written('src/logging.ts'),
      'probe.ts': `import { once } from 'node:events';

import { flushLogs } from './src/logging.ts';

const warned = once(process, 'warning');
process.emitWarning('The lease was not given back', { code: 'LEASE_KEPT' });
await warned;
await flushLogs();
`,
    },
  });
  await linkPackages(folder.path, ['@zukhruf/evlog', 'evlog', 'hono']);
  const logDir = join(folder.path, 'logs');
  const { serve } = readManifest(tree, 'apps/backend/package.json').nx.targets;

  const run = await new Command(
    process.execPath,
    ['--conditions=@zukhruf/source', 'probe.ts'],
    {
      env: {
        ...serve.options.env,
        LOG_DIR: logDir,
        DEPLOYMENT_ENVIRONMENT: 'test',
      },
      clock: globalThis,
      cwd: folder.path,
    },
  ).run();

  assert.equal(run.exitCode, 0, run.stderr);
  // evlog writes a warning on stderr, and each line there is JSON.
  const lines = run.stderr.split('\n').filter((line) => line !== '');
  assert.deepEqual(
    lines.map((line) => parseJson<{ event: unknown }>(line).event),
    ['process.warning'],
  );
  assert.partialDeepStrictEqual(await onlyEvent(logDir), {
    level: 'warn',
    event: 'process.warning',
    error: { message: 'The lease was not given back', code: 'LEASE_KEPT' },
  });
  const dockerfile = written('Dockerfile');
  assert.match(
    dockerfile.slice(dockerfile.indexOf('AS runtime')),
    /^ENV NODE_NO_WARNINGS=1$/m,
  );
});

// The tests that node-app writes, run on disk against the server that it writes.
// zukhruf does not install @godaddy/terminus, so a stand-in with no health
// check and no drain takes its place: a SIGTERM then ends the server at once.
test('the tests of a new app pass against its server on a free port, and the server gets no variable of the test process', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const files: Record<string, string> = {
    'node_modules/@godaddy/terminus/package.json':
      '{ "name": "@godaddy/terminus", "type": "module", "exports": "./index.js" }',
    'node_modules/@godaddy/terminus/index.js':
      'export function createTerminus() {}\n',
  };
  for (const { type, path, content } of tree.listChanges()) {
    if (type !== 'DELETE' && path.startsWith('apps/backend/')) {
      files[path] = content?.toString() ?? '';
    }
  }
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  await linkPackages(folder.path, [
    '@hono/node-server',
    '@sdk-it/hono',
    '@zukhruf/evlog',
    '@zukhruf/process',
    'evlog',
    'hono',
    'zod',
  ]);

  const run = await new Command(
    process.execPath,
    ['--test', '--test-reporter=tap', 'src/app.test.ts'],
    {
      // Nx loads the .env of the project into its test target. The build sha
      // would fail the health check, and the host would stop the server.
      env: { BUILD_SHA: 'c0ffee', HOST: 'not-a-host', PORT: '3000' },
      clock: globalThis,
      cwd: join(folder.path, 'apps/backend'),
    },
  ).run();

  assert.equal(run.exitCode, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /^# pass 2$/m);
});

// The modules that node-app writes type-check against @zukhruf/evlog's
// source, through its @zukhruf/source condition, with the tsconfigs of
// node-app and init: what a new app's typecheck sees once npm installs the
// release.
test('the app, env and logging modules that node-app writes type-check against @zukhruf/evlog', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const files: Record<string, string> = {};
  for (const path of [
    'tsconfig.base.json',
    'apps/backend/tsconfig.app.json',
    'apps/backend/src/app.ts',
    'apps/backend/src/env.ts',
    'apps/backend/src/logging.ts',
    'apps/backend/src/routes/healthz.route.ts',
  ]) {
    files[path] = generatedFile(tree, path);
  }
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  await linkPackages(folder.path, [
    '@zukhruf/evlog',
    'evlog',
    'hono',
    '@sdk-it/hono',
    'zod',
    '@types/node',
  ]);
  const configPath = join(folder.path, 'apps/backend/tsconfig.app.json');
  const config = ts.getParsedCommandLineOfConfigFile(
    configPath,
    { customConditions: ['@zukhruf/source'], noEmit: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  assert.ok(config, `${configPath} does not parse`);
  // server.ts imports @godaddy/terminus, which zukhruf does not install, and
  // startup.ts only server.ts imports.
  const roots = config.fileNames.filter(
    (file) => !/\/src\/(?:server|startup)\.ts$/.test(file),
  );

  const program = ts.createProgram(roots, config.options);

  const appFolder = join(folder.path, 'apps/backend/');
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.file?.fileName.startsWith(appFolder));
  assert.deepEqual(
    diagnostics.map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    ),
    [],
  );
  assert.ok(
    program
      .getSourceFiles()
      .some((file) =>
        file.fileName.endsWith('/packages/evlog/src/hono/request-logging.ts'),
      ),
    'the program did not read the source of @zukhruf/evlog',
  );
});

test('the log files go to LOG_DIR, and pretty output follows LOG_PRETTY, and the environment comes from DEPLOYMENT_ENVIRONMENT', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const logging = tree.read('apps/backend/src/logging.ts', 'utf-8') ?? '';
  assert.match(logging, /^const logDir = process\.env\.LOG_DIR;$/m);
  assert.match(
    logging,
    /const file =\n\s+logDir === undefined\n\s+\? undefined\n\s+: new FileSink\(\{\n\s+directory: logDir,/,
  );
  assert.match(logging, /^ {2}pretty: process\.env\.LOG_PRETTY === 'true',$/m);
  assert.match(
    logging,
    /^ {4}environment: process\.env\.DEPLOYMENT_ENVIRONMENT,$/m,
  );
  assert.doesNotMatch(logging, /NODE_ENV/);
  const env = tree.read('apps/backend/src/env.ts', 'utf-8') ?? '';
  assert.match(
    env,
    /^ {2}DEPLOYMENT_ENVIRONMENT: z\.enum\(\['local', 'test', 'production'\]\),$/m,
  );
  assert.match(env, /^ {2}LOG_DIR: z\.string\(\)\.min\(1\)\.optional\(\),$/m);
  assert.match(
    env,
    /^ {2}LOG_PRETTY: z\.enum\(\['true', 'false'\]\)\.optional\(\),$/m,
  );
  assert.match(
    tree.read('apps/backend/.env.example', 'utf-8') ?? '',
    /^DEPLOYMENT_ENVIRONMENT=local$/m,
  );
});

test('logging.ts writes only the facts of the app: the level, the request id, the route and the redaction come from @zukhruf/evlog', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const logging = tree.read('apps/backend/src/logging.ts', 'utf-8') ?? '';
  assert.match(logging, /^ {2}extends: serverPreset\(\),$/m);
  assert.doesNotMatch(
    logging,
    /levelFromStatus|requestId|routePath|matchedRoutes|logError|'password'|'token'/,
  );
  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  assert.match(
    app,
    /app\.use\(\n(?:\s+\/\/.*\n)*\s+contextStorage\(\),\n\s+requestLogging\(config\),/,
  );
});

test('logging.ts declares no variable of Hono: @zukhruf/evlog/hono types log and requestId beside requestLogging()', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const logging = tree.read('apps/backend/src/logging.ts', 'utf-8') ?? '';
  assert.doesNotMatch(logging, /declare module|ContextVariableMap|evlog\/hono/);
});

test('env.ts declares no NODE_ENV, and a backend alone serves no UI', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const env = tree.read('apps/backend/src/env.ts', 'utf-8') ?? '';
  assert.doesNotMatch(env, /NODE_ENV|UI_ROOT/);
  assert.doesNotMatch(
    tree.read('apps/backend/src/app.ts', 'utf-8') ?? '',
    /UI_ROOT|ui\.route/,
  );
  assert.doesNotMatch(
    tree.read('apps/backend/Dockerfile', 'utf-8') ?? '',
    /UI_ROOT/,
  );
});

test('the code that node-app writes reads no NODE_ENV', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(await lintNodeEnv(tree), []);
});

test('the .env written from the example sets NODE_ENV=production, and the sdk target runs under production', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    tree.read('apps/backend/.env', 'utf-8') ?? '',
    /^NODE_ENV=production$/m,
  );
  assert.deepEqual(
    readManifest(tree, 'apps/backend/.sdk-it/package.json').nx.targets.sdk
      .options,
    { cwd: '{projectRoot}', env: { NODE_ENV: 'production' } },
  );
});

test('serve runs on Node: nx.json registers @nx/js/node in place of @nx/js/tsx, and the root installs no tsx (#9834)', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const plugins = readJson<NxJsonConfiguration>(tree, 'nx.json').plugins ?? [];
  const names = plugins.map((entry) =>
    typeof entry === 'string' ? entry : entry.plugin,
  );
  assert.ok(names.includes('@nx/js/node'), names.join(', '));
  assert.ok(!names.includes('@nx/js/tsx'), names.join(', '));
  assert.ok(!rootPackageNames(tree).includes('tsx'));
});

test('a @nx/js/tsx entry and a tsx that were there stay, and @nx/js/node joins them', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    ...readJson<NxJsonConfiguration>(tree, 'nx.json'),
    plugins: ['@nx/js/tsx'],
  });
  writeJson(tree, 'package.json', {
    ...readManifest(tree, 'package.json'),
    devDependencies: { tsx: '4.23.16' },
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const plugins = readJson<NxJsonConfiguration>(tree, 'nx.json').plugins ?? [];
  assert.ok(plugins.includes('@nx/js/tsx'));
  assert.ok(plugins.includes('@nx/js/node'));
  assert.equal(
    readManifest(tree, 'package.json').devDependencies.tsx,
    '4.23.16',
  );
});

test('node-app run again on a backend that prisma wired keeps the ^up of its serve', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(
    readManifest(tree, 'apps/backend/package.json').nx.targets.serve,
    {
      dependsOn: ['^build', '^up'],
      options: { env: { NODE_ENV: 'production', NODE_NO_WARNINGS: '1' } },
    },
  );
});
