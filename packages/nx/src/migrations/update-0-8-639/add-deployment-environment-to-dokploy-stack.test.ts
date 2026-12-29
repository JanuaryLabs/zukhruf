import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import dokployGenerator from '../../generators/dokploy/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import addDeploymentEnvironmentToDokployStack from './add-deployment-environment-to-dokploy-stack.ts';

const mainTf = 'infra/src/environments/production/main.tf';

/** A backend delivered by dokploy, as the generators write them now. */
async function delivered(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });
  return tree;
}

/** The main.tf as the dokploy generator wrote it before #6701, so also before the endpoint of #11746. */
function writtenBefore(tree: Tree): string {
  const now = (tree.read(mainTf, 'utf-8') ?? '').replace(
    /^ {4}# The OTLP collector .*\n {4}OTEL_EXPORTER_OTLP_ENDPOINT = .*\n/m,
    '',
  );
  const before = now.replace(
    /^ {4}# The environment on each log event of the app\.\n {4}DEPLOYMENT_ENVIRONMENT = "production"\n/m,
    '',
  );
  assert.notEqual(before, now);
  tree.write(mainTf, before);
  return now;
}

test('a main.tf that sets DEPLOYMENT_ENVIRONMENT keeps its value, and a second run writes nothing', async () => {
  const tree = await delivered();
  writtenBefore(tree);
  const staging = (tree.read(mainTf, 'utf-8') ?? '').replace(
    '# Generators add env keys above this line.',
    'DEPLOYMENT_ENVIRONMENT = "staging"\n    # Generators add env keys above this line.',
  );
  tree.write(mainTf, staging);
  const before = changes(tree);

  addDeploymentEnvironmentToDokployStack(tree);

  assert.deepEqual(changes(tree), before);
  assert.equal(tree.read(mainTf, 'utf-8'), staging);
});

test('a main.tf without the marker stays as it is, and a next step names the key to add', async () => {
  const tree = await delivered();
  writtenBefore(tree);
  const unmarked = (tree.read(mainTf, 'utf-8') ?? '').replace(
    /^ +# Generators add env keys above this line\.\n/m,
    '',
  );
  tree.write(mainTf, unmarked);

  const { nextSteps } = addDeploymentEnvironmentToDokployStack(tree);

  assert.equal(tree.read(mainTf, 'utf-8'), unmarked);
  assert.match(
    nextSteps.join('\n'),
    /infra\/src\/environments\/production\/main\.tf has no "# Generators add env keys above this line\." line[\s\S]*DEPLOYMENT_ENVIRONMENT = "production"/,
  );
});
