import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import addLocalPostgres from './add-local-postgres.ts';

interface Manifest {
  nx: { targets: Record<string, { dependsOn?: unknown[] }> };
}

const envFiles = [
  'apps/backend/.env.example',
  'apps/backend/.env',
  'packages/db/.env.example',
  'packages/db/.env',
];

/** A backend and its db package as the generators wrote them before #4792. */
async function oldWorkspace(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  updateJson(tree, 'packages/db/package.json', (manifest: Manifest) => {
    delete manifest.nx.targets['up'];
    delete manifest.nx.targets['down'];
    return manifest;
  });
  updateJson(tree, 'apps/backend/package.json', (manifest: Manifest) => {
    const serve = manifest.nx.targets['serve'];
    if (serve?.dependsOn !== undefined) {
      serve.dependsOn = serve.dependsOn.filter((entry) => entry !== '^up');
    }
    return manifest;
  });
  for (const path of envFiles) {
    const content = tree.read(path, 'utf-8') ?? '';
    tree.write(
      path,
      content.replace(/^CONNECTION_STRING=.*$/m, 'CONNECTION_STRING='),
    );
  }
  return tree;
}

test('a CONNECTION_STRING with a value keeps it', async () => {
  const tree = await oldWorkspace();
  const own = 'PORT=3000\nCONNECTION_STRING=postgresql://localhost/app\n';
  tree.write('apps/backend/.env', own);

  await addLocalPostgres(tree);

  assert.equal(tree.read('apps/backend/.env', 'utf-8'), own);
});
