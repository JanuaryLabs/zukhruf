import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, readJson, updateJson } from '@nx/devkit';

import { checkAndTestPath } from '../../generators/dokploy/files.ts';
import dokployGenerator from '../../generators/dokploy/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import sdkItGenerator from '../../generators/sdk-it/generator.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import { restoreHostServe } from '../../testing/restore-host-serve.ts';
import nodeEnvProduction from './node-env-production.ts';

interface Target {
  options?: { env?: Record<string, string> };
}
interface Manifest {
  nx: { targets: Record<string, Target> };
}
interface NxJson {
  targetDefaults: Record<string, Target>;
}

/** A backend, its db package, a web and the dokploy delivery, with the workflows as ADR 0016 wrote them. */
async function workspace(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await sdkItGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });
  restoreHostServe(tree);
  tree.rename(checkAndTestPath, '.github/workflows/ci.yml');
  for (const path of [
    '.github/workflows/ci.yml',
    '.github/workflows/deploy.yml',
  ]) {
    tree.write(
      path,
      (tree.read(path, 'utf-8') ?? '').replace(
        '  NODE_ENV: production\n',
        `  NODE_ENV: production
  # npm omits devDependencies under NODE_ENV=production.
  npm_config_include: dev
`,
      ),
    );
  }
  return tree;
}

const withoutNodeEnv = (target: Target | undefined) => {
  if (target?.options?.env === undefined) return;
  delete target.options.env['NODE_ENV'];
};

/** The same workspace as the generators wrote it before ADR 0016. */
async function oldWorkspace(): Promise<Tree> {
  const tree = await workspace();
  updateJson(tree, 'nx.json', (nxJson: NxJson) => {
    withoutNodeEnv(nxJson.targetDefaults['test']);
    withoutNodeEnv(nxJson.targetDefaults['serve']);
    return nxJson;
  });
  updateJson(tree, 'apps/backend/package.json', (manifest: Manifest) => {
    const env = manifest.nx.targets['serve']?.options?.env;
    if (env !== undefined) env['NODE_ENV'] = 'development';
    return manifest;
  });
  updateJson(
    tree,
    'apps/backend/.sdk-it/package.json',
    (manifest: Manifest) => {
      withoutNodeEnv(manifest.nx.targets['sdk']);
      return manifest;
    },
  );
  updateJson(tree, 'packages/db/package.json', (manifest: Manifest) => {
    withoutNodeEnv(manifest.nx.targets['up']);
    return manifest;
  });
  updateJson(tree, 'apps/web/package.json', (manifest: Manifest) => {
    delete manifest.nx.targets['dev'];
    delete manifest.nx.targets['serve'];
    return manifest;
  });
  for (const path of [
    'apps/backend/.env.example',
    'apps/backend/.env',
    'packages/db/.env.example',
    'packages/db/.env',
    'infra/.env.example',
  ]) {
    const content = tree.read(path, 'utf-8') ?? '';
    tree.write(
      path,
      content.replace(/^# .*NODE_ENV.*\n/m, '').replace(/^NODE_ENV=.*\n/m, ''),
    );
  }
  for (const path of [
    '.github/workflows/ci.yml',
    '.github/workflows/deploy.yml',
  ]) {
    const content = tree.read(path, 'utf-8') ?? '';
    tree.write(
      path,
      content
        .replace(/^# Every setup runs under production.*\n/m, '')
        .replace(/^ {2}# Every setup runs under production.*\n/m, '')
        .replace(/^ {2}NODE_ENV: production\n/m, '')
        .replace(/^ {2}# npm omits devDependencies.*\n/m, '')
        .replace(/^ {2}npm_config_include: dev\n/m, '')
        .replace(/^env:\n\n/m, ''),
    );
  }
  const mainTf = 'infra/src/environments/production/main.tf';
  tree.write(
    mainTf,
    (tree.read(mainTf, 'utf-8') ?? '')
      .replace(/^# ALLOWED_ORIGINS is the public origin.*\n/m, '')
      .replace(/^ +ALLOWED_ORIGINS = .*\n/m, ''),
  );
  return tree;
}

const env = (tree: Tree, path: string, target: string) =>
  readJson<Manifest>(tree, path).nx.targets[target]?.options?.env?.['NODE_ENV'];

test('a backend serve with a NODE_ENV of its own other than the old development keeps it', async () => {
  const tree = await oldWorkspace();
  updateJson(tree, 'apps/backend/package.json', (manifest: Manifest) => {
    const target = manifest.nx.targets['serve'];
    if (target?.options?.env !== undefined)
      target.options.env['NODE_ENV'] = 'staging';
    return manifest;
  });

  await nodeEnvProduction(tree);

  assert.equal(env(tree, 'apps/backend/package.json', 'serve'), 'staging');
});
