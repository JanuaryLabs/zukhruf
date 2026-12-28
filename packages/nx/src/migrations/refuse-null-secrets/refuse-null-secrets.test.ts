import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import dokployGenerator from '../../generators/dokploy/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import refuseNullSecrets from './refuse-null-secrets.ts';

const variables = 'infra/src/environments/production/variables.tf';

const validationBefore = `  validation {
    condition     = length(var.ghcr_pull_token) > 0
    error_message = "The GHCR pull token is empty: set the GHCR_PULL_TOKEN secret."
  }
`;

/** A backend delivered by dokploy, with `validation` as what ghcr_pull_token has after its first lines. */
async function deliveredWith(
  validation: string,
): Promise<{ tree: Tree; now: Map<string, string | undefined> }> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await dokployGenerator(tree, {
    api: 'apps/backend',
    owner: 'acme',
    registryUser: 'octocat',
  });
  const now = changes(tree);
  const text = generatedFile(tree, variables);
  const written =
    /(?<=^variable "ghcr_pull_token" \{\n(?: {2}\w.*\n)+\n)[\s\S]*?(?=^\})/m;
  assert.match(text, written);
  tree.write(
    variables,
    text.replace(written, () => validation),
  );
  return { tree, now };
}

test('the check that dokploy wrote for the GHCR pull token becomes the one that it writes now, with no next step, and a second run changes nothing', async () => {
  const { tree, now } = await deliveredWith(validationBefore);

  const first = refuseNullSecrets(tree);
  const moved = changes(tree);
  const second = refuseNullSecrets(tree);

  assert.deepEqual(moved, now);
  assert.deepEqual(first.nextSteps, []);
  assert.deepEqual(changes(tree), moved);
  assert.deepEqual(second.nextSteps, []);
});

void test.each(
  [
    [
      'another condition',
      validationBefore.replace(
        'length(var.ghcr_pull_token) > 0',
        'startswith(var.ghcr_pull_token, "ghp_")',
      ),
    ],
    ['no validation', ''],
  ] as const,
  ([state, validation]) =>
    test(`a GHCR pull token with ${state} stays, and one next step gives the condition to write`, async () => {
      const { tree } = await deliveredWith(validation);
      const before = changes(tree);

      const { nextSteps } = refuseNullSecrets(tree);

      assert.deepEqual(changes(tree), before);
      assert.deepEqual(nextSteps, [
        `refuse-null-secrets: the validation of ghcr_pull_token in ${variables} is not as dokploy wrote it, so it stays. deploy.yml gives the text null for a GHCR_PULL_TOKEN that is not set, and a check that accepts it lets the deploy fail at the image pull. By hand, unless yours refuses it already: add a validation with condition = !contains(["", "null"], var.ghcr_pull_token)`,
      ]);
    }),
);

test('a check of a person that has the new condition gets no next step', async () => {
  const { tree } = await deliveredWith(`  validation {
    condition     = !contains(["", "null"], var.ghcr_pull_token)
    error_message = "Ask Sam for the token."
  }
`);
  const before = changes(tree);

  const { nextSteps } = refuseNullSecrets(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

test('an infra with public images, which has no such variable, stays with no next step', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });
  const before = changes(tree);

  const { nextSteps } = refuseNullSecrets(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

test('a repo with no infra of dokploy stays with no next step', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const before = changes(tree);

  const { nextSteps } = refuseNullSecrets(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});
