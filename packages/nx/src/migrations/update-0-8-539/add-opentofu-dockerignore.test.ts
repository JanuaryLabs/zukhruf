import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import dokployGenerator from '../../generators/dokploy/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import addOpentofuDockerignore from './add-opentofu-dockerignore.ts';

const read = (tree: Tree) => tree.read('.dockerignore', 'utf-8') ?? '';

const added =
  '**/*.tfstate\n**/*.tfstate.*\n**/*.tfvars\n**/*.tfvars.json\n**/tfplan\n';

test('a repo that dokploy set up before 0.8.539 gets the state, tfvars and plan lines once', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });
  tree.write('infra/compose.dokploy.yml', 'services: {}\n');
  const before = read(tree).replace(added, '');
  tree.write('.dockerignore', before);
  assert.match(before, /\*\*\/\.terraform\n$/);

  addOpentofuDockerignore(tree);

  assert.equal(read(tree), `${before}${added}`);
});

test('a second run writes nothing', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });
  tree.write('infra/compose.dokploy.yml', 'services: {}\n');
  tree.write('.dockerignore', 'node_modules\n**/.terraform\n');
  addOpentofuDockerignore(tree);
  const first = read(tree);

  addOpentofuDockerignore(tree);

  assert.equal(read(tree), first);
  assert.equal(first, `node_modules\n**/.terraform\n${added}`);
});

test('a repo without dokploy keeps its .dockerignore', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const before = read(tree);

  addOpentofuDockerignore(tree);

  assert.equal(read(tree), before);
});
