import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type NxJsonConfiguration, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { readNxJson } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import addPortlessProxyEnv from './add-portless-proxy-env.ts';

/** A backend as node-app wrote it before #4768: a portless target, no proxy env. */
async function oldBackend() {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    delete nxJson.targetDefaults?.['portless'];
    return nxJson;
  });
  return tree;
}

test('a proxy env that is there keeps its values', async () => {
  const tree = await oldBackend();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.targetDefaults = {
      ...nxJson.targetDefaults,
      portless: { options: { env: { PORTLESS_HTTPS: '0' } } },
    };
    return nxJson;
  });

  await addPortlessProxyEnv(tree);

  assert.deepEqual(readNxJson(tree).targetDefaults.portless.options.env, {
    PORTLESS_HTTPS: '0',
    PORTLESS_UNPRIVILEGED: '1',
  });
});
