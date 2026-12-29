import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type NxJsonConfiguration, updateJson } from '@nx/devkit';

import prismaGenerator from '../../generators/prisma/generator.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import addPrismaClientInputs from './add-prisma-client-inputs.ts';

/** A db package as the prisma generator wrote it before #4826: no client input. */
async function oldDbPackage() {
  const tree = generatorTree();
  await prismaGenerator(tree, { directory: 'packages/db' });
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    for (const target of ['typecheck', 'build']) {
      const entry = nxJson.targetDefaults?.[target];
      if (entry !== undefined && !Array.isArray(entry)) {
        entry.inputs = ['production', '^production'];
      }
    }
    return nxJson;
  });
  return tree;
}

test('a second run writes nothing', async () => {
  const tree = await oldDbPackage();
  await addPrismaClientInputs(tree);
  const after = tree.read('nx.json', 'utf-8');

  await addPrismaClientInputs(tree);

  assert.equal(tree.read('nx.json', 'utf-8'), after);
});
