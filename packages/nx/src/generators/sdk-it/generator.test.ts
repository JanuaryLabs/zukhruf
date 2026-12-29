import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
  type Tree,
  parseJson,
  readJsonFile,
  updateJson,
  writeJson,
} from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import {
  type GeneratedManifest,
  readManifest,
  readNxJson,
  readTsconfig,
} from '../../testing/generated-json.ts';
import {
  changes,
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { linkPackages } from '../../testing/link-packages.ts';
import { captureLogs } from '../../testing/logger.ts';
import authGenerator from '../auth/generator.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import pairGenerator from '../pair/generator.ts';
import prismaGenerator from '../prisma/generator.ts';
import reactAppGenerator from '../react-app/generator.ts';
import { appPackageVersions } from '../versions.ts';
import sdkItGenerator from './generator.ts';

const backend = 'apps/backend';
const healthz = `${backend}/src/routes/healthz.route.ts`;

/** The number of lines of a file that are `line`. */
const count = (tree: Tree, path: string, line: string) =>
  generatedFile(tree, path)
    .split('\n')
    .filter((entry) => entry === line).length;

test('the root gets the tools of sdk-it, and the hono of the backend, so npm installs one copy of its types (#7272)', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  updateJson(
    tree,
    'apps/backend/package.json',
    (manifest: GeneratedManifest) => {
      manifest.dependencies.hono = '5.0.4';
      return manifest;
    },
  );

  await sdkItGenerator(tree, { directory: backend });

  const { devDependencies } = readManifest(tree, 'package.json');
  assert.equal(
    devDependencies['@sdk-it/cli'],
    appPackageVersions['@sdk-it/cli'],
  );
  assert.equal(
    devDependencies['@sdk-it/openapi'],
    appPackageVersions['@sdk-it/openapi'],
  );
  assert.equal(devDependencies.hono, '5.0.4');
  assert.ok(
    readNxJson(tree).namedInputs.production.includes(
      '!{projectRoot}/sdk-it.config.{js,ts,mjs,mts}',
    ),
  );
  assert.ok(
    readNxJson(tree).namedInputs.production.includes(
      '!{projectRoot}/openapi.ts',
    ),
  );
});

test('a tsconfig.scripts.json that is there keeps its files and gets those of sdk-it', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  writeJson(tree, 'apps/backend/tsconfig.scripts.json', {
    include: ['seed.ts'],
  });

  await sdkItGenerator(tree, { directory: backend });

  assert.deepEqual(
    readTsconfig(tree, 'apps/backend/tsconfig.scripts.json').include,
    ['seed.ts', 'openapi.ts', 'sdk-it.config.ts'],
  );
});

test('a health route that a person changed stays, with no @sdk-it/hono and a message that says how a route gets into the client', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  const mine = `${generatedFile(tree, healthz)}// Mine.\n`;
  tree.write(healthz, mine);

  const { info } = await captureLogs(() =>
    sdkItGenerator(tree, { directory: backend }),
  );

  assert.equal(generatedFile(tree, healthz), mine);
  assert.equal(
    readManifest(tree, 'apps/backend/package.json').dependencies[
      '@sdk-it/hono'
    ],
    undefined,
  );
  assert.equal(info.length, 1);
  assert.match(
    String(info[0]?.[0]),
    /healthz\.route\.ts is not the one that node-app writes, so it stays\. A route is in the client when it passes `validate` of @sdk-it\/hono\/runtime/,
  );
});

test('a client stub and a config that were edited by hand stay', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  const stub = '{\n  "name": "custom"\n}\n';
  tree.write('apps/backend/.sdk-it/package.json', stub);
  tree.write('apps/backend/openapi.ts', '// Mine.\n');

  await sdkItGenerator(tree, { directory: backend });

  assert.equal(generatedFile(tree, 'apps/backend/.sdk-it/package.json'), stub);
  assert.equal(generatedFile(tree, 'apps/backend/openapi.ts'), '// Mine.\n');
});

test('with --bundler=none, the backend has the build-deps that the client runs, and a second run changes nothing', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend, bundler: 'none' });
  await sdkItGenerator(tree, { directory: backend });
  const firstRun = changes(tree);

  await sdkItGenerator(tree, { directory: backend });

  assert.deepEqual(changes(tree), firstRun);
  assert.deepEqual(
    readManifest(tree, 'apps/backend/package.json').nx.targets['build-deps'],
    { dependsOn: ['^build'] },
  );
});

test('npm ci of the image gets the manifest of the client, and the image keeps its web app', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: backend, web: 'apps/web' });
  const paired = generatedFile(tree, 'apps/backend/Dockerfile');

  await sdkItGenerator(tree, { directory: backend });

  assert.equal(generatedFile(tree, 'apps/backend/Dockerfile'), paired);
  assert.match(
    paired,
    /^COPY --parents .* apps\/backend\/\.sdk-it\/package\.json \.\/$/m,
  );
  assert.match(paired, /--projects @acme\/backend,@acme\/web$/m);
});

test('a .dockerignore that no generator wrote stays, and the message names the lines', async () => {
  const tree = generatorTree();
  tree.write('.dockerignore', 'node_modules\n');
  await nodeAppGenerator(tree, { directory: backend });

  const { warn } = await captureLogs(() =>
    sdkItGenerator(tree, { directory: backend }),
  );

  assert.equal(generatedFile(tree, '.dockerignore'), 'node_modules\n');
  assert.match(
    warn.map(String).join('\n'),
    /No generator wrote \.dockerignore, so it stays\..*\*\*\/\.sdk-it\/src, \*\*\/\.sdk-it\/dist, \*\*\/\.sdk-it\/\.project-hash/,
  );
});

test('a folder that is no node-app stops the generator, which writes nothing', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/backend/package.json', { name: '@acme/backend' });
  const before = changes(tree);

  await assert.rejects(
    sdkItGenerator(tree, { directory: backend }),
    /apps\/backend has no src\/server\.ts with the line "\/\/ @nx-target-name: serve", so it is not a node-app\. Run @zukhruf\/nx:node-app apps\/backend first\./,
  );

  assert.deepEqual(changes(tree), before);
});

/** Runs the generators in an order over a copy of `base`, because node-app draws its ports. JSON is parsed, as the order of keys says nothing, and the random secret is blank. */
async function filesAfter(
  base: Tree,
  steps: readonly ('sdk-it' | 'prisma' | 'auth')[],
) {
  const tree = generatorTree();
  for (const [path, content] of changes(base)) {
    if (content !== undefined) tree.write(path, content);
  }
  for (const step of steps) {
    if (step === 'sdk-it') {
      await sdkItGenerator(tree, { directory: backend });
    } else if (step === 'prisma') {
      await prismaGenerator(tree, {
        directory: 'packages/db',
        backend,
        port: 21_001,
      });
    } else {
      await authGenerator(tree, { backend, db: 'packages/db' });
    }
  }
  return Object.fromEntries(
    [...fileContents(tree)].map(([path, content = '']) => [
      path,
      path.endsWith('.json')
        ? parseJson<object>(content)
        : content.replace(/^BETTER_AUTH_SECRET=.*$/m, 'BETTER_AUTH_SECRET='),
    ]),
  );
}

test('prisma, auth, sdk-it write what sdk-it, prisma, auth write', async () => {
  const base = generatorTree();
  await nodeAppGenerator(base, { directory: backend });

  const files = await filesAfter(base, ['prisma', 'auth', 'sdk-it']);

  assert.deepEqual(files, await filesAfter(base, ['sdk-it', 'prisma', 'auth']));
});

// The pinned sdk-it runs the sdk target of a new client on disk: the app and the
// base tsconfig that node-app, sdk-it and init write, with the packages that the app,
// its sdk-it config and the generated client import linked from this repo
// (#7749).
test('the sdk target of a new client generates its client and writes the committed stub back unchanged', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await sdkItGenerator(tree, { directory: 'apps/backend' });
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

test('a second client adds no line and no workspace twice', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  await nodeAppGenerator(tree, { directory: 'apps/billing' });

  await sdkItGenerator(tree, { directory: backend });
  await sdkItGenerator(tree, { directory: 'apps/billing' });

  assert.equal(count(tree, '.gitignore', '**/.sdk-it/*'), 1);
  assert.equal(count(tree, '.dockerignore', '**/.sdk-it/src'), 1);
  const { workspaces } = readManifest(tree, 'package.json');
  assert.deepEqual(
    workspaces.filter((entry) => entry.endsWith('/.sdk-it')),
    ['apps/backend/.sdk-it', 'apps/billing/.sdk-it'],
  );
});
