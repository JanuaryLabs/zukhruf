import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { repository } from './testing/pre-commit-repository.ts';

const pinsOnly = `import { NoNumericPins, preCommit } from '@zukhruf/git-hooks';
await preCommit([new NoNumericPins()]);
`;

test('a commit that pins Node by number in .nvmrc, a workflow or a Dockerfile is stopped, and the hook names each line', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, pinsOnly);
  await mkdir(join(repo.root, '.github/workflows'), { recursive: true });
  await repo.write('.nvmrc', '22\n');
  await repo.write(
    '.github/workflows/ci.yml',
    "jobs:\n  ci:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: '22.x'\n",
  );
  await repo.write('Dockerfile', 'FROM node:22-alpine\nRUN npm ci\n');
  await mkdir(join(repo.root, 'docker'), { recursive: true });
  await repo.write('docker/dockerfile.api', 'FROM node:24-slim\n');
  await repo.git('add', '.');

  // Act
  const result = await repo.commit('pin node');

  // Assert
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /\.nvmrc:1/);
  assert.match(result.stderr, /\.github\/workflows\/ci\.yml:6/);
  assert.match(result.stderr, /Dockerfile:1/);
  assert.match(result.stderr, /docker\/dockerfile\.api:1/);
  assert.match(result.stderr, /lts\/\*/);
});

test('a commit that pins npm by number, or sets engines, is stopped', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, pinsOnly);
  await mkdir(join(repo.root, '.github/workflows'), { recursive: true });
  await repo.write(
    'package.json',
    `${JSON.stringify(
      {
        type: 'module',
        engines: { node: '>=22', npm: '>=11' },
        packageManager: 'npm@11.0.0',
        allowScripts: { 'esbuild@0.25.0': true },
      },
      null,
      2,
    )}\n`,
  );
  await repo.write(
    '.github/workflows/release.yml',
    'jobs:\n  release:\n    steps:\n      - run: npm install -g npm@11\n',
  );
  await repo.git('add', '.');

  // Act
  const result = await repo.commit('pin npm');

  // Assert
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /package\.json.*engines\.node/);
  assert.match(result.stderr, /package\.json.*engines\.npm/);
  assert.match(result.stderr, /package\.json.*packageManager/);
  assert.match(result.stderr, /package\.json.*esbuild@0\.25\.0/);
  assert.match(result.stderr, /release\.yml:4/);
});

test('a commit whose devEngines gives node or npm a version with a number is stopped, and the hook names each one', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, pinsOnly);
  const manifests = {
    'npm-object': {
      packageManager: { name: 'npm', version: '>=12', onFail: 'error' },
    },
    'node-object': { runtime: { name: 'node', version: '^24.0.0' } },
    arrays: {
      runtime: [{ name: 'bun' }, { name: 'node', version: '24.x' }],
      packageManager: [
        { name: 'pnpm', version: '>=10' },
        { name: 'npm', version: '12' },
      ],
    },
  };
  for (const [name, devEngines] of Object.entries(manifests)) {
    await mkdir(join(repo.root, name));
    await repo.write(`${name}/package.json`, JSON.stringify({ devEngines }));
  }
  await repo.git('add', '.');

  // Act
  const result = await repo.commit('pin devEngines');

  // Assert
  assert.notEqual(result.code, 0);
  assert.deepEqual(result.stderr.match(/\S+\/package\.json {2}.*/g)?.sort(), [
    'arrays/package.json  devEngines.packageManager npm 12',
    'arrays/package.json  devEngines.runtime node 24.x',
    'node-object/package.json  devEngines.runtime node ^24.0.0',
    'npm-object/package.json  devEngines.packageManager npm >=12',
  ]);
  assert.match(result.stderr, /drop .*each devEngines version/);
});

test('a commit whose devEngines names node and npm without a number, or numbers another tool, passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, pinsOnly);
  const manifests = {
    'no-version': {
      runtime: { name: 'node' },
      packageManager: [{ name: 'npm', onFail: 'warn' }],
    },
    alias: {
      runtime: { name: 'node', version: 'lts' },
      packageManager: { name: 'npm', version: '*' },
    },
    'other-tools': {
      runtime: { name: 'bun', version: '>=1.2' },
      packageManager: { name: 'pnpm', version: '>=10' },
    },
    'not-objects': { runtime: null, packageManager: ['npm', null, 7] },
    null: null,
  };
  for (const [name, devEngines] of Object.entries(manifests)) {
    await mkdir(join(repo.root, name));
    await repo.write(`${name}/package.json`, JSON.stringify({ devEngines }));
  }
  await repo.git('add', '.');

  // Act
  const result = await repo.commit('devEngines without a number');

  // Assert
  assert.equal(result.code, 0, result.stderr);
});

test('a commit with lts aliases, npm@latest, an @types/node range and the known exceptions passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, pinsOnly);
  await mkdir(join(repo.root, '.github/workflows'), { recursive: true });
  await mkdir(join(repo.root, 'docs'));
  await repo.write('.nvmrc', 'lts/*\n');
  await repo.write(
    '.github/workflows/ci.yml',
    'jobs:\n  ci:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: lts/*\n      - run: npm install -g npm@latest\n',
  );
  await repo.write('Dockerfile', 'FROM node:lts-alpine\nRUN npm ci\n');
  await repo.write(
    'package.json',
    `${JSON.stringify({ type: 'module', devDependencies: { '@types/node': '^24.0.0' } }, null, 2)}\n`,
  );
  await repo.write(
    'eas.json',
    `${JSON.stringify({ build: { base: { node: '24.11.0' } } }, null, 2)}\n`,
  );
  await repo.write(
    'package-lock.json',
    `${JSON.stringify({ packages: { 'node_modules/esbuild': { engines: { node: '>=18' } } } }, null, 2)}\n`,
  );
  await mkdir(join(repo.root, 'extension'));
  await repo.write(
    'extension/package.json',
    `${JSON.stringify({ engines: { vscode: '^1.85.0' } }, null, 2)}\n`,
  );
  await repo.write(
    'docs/plan.md',
    'On 2026-10-29 the CI image still ran node 22.\n',
  );
  await repo.git('add', '.');

  // Act
  const result = await repo.commit('lts everywhere');

  // Assert
  assert.equal(result.code, 0, result.stderr);
});
