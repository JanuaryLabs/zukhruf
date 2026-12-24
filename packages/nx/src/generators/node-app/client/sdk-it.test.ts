import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { parseJson, readJsonFile } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import {
  type GeneratedManifest,
  readManifest,
} from '../../../testing/generated-json.ts';
import {
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import { linkPackages } from '../../../testing/link-packages.ts';
import nodeAppGenerator from '../generator.ts';
import { clientManifest, clientTsconfig } from './package.ts';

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
