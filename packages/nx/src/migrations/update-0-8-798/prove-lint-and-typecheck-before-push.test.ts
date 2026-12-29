import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import proveLintAndTypecheckBeforePush from './prove-lint-and-typecheck-before-push.ts';

const path = '.husky/pre-push.ts';

const stays = (targets: string): string =>
  `prove-lint-and-typecheck-before-push: ${path} stays, since the migration finds no place for ${targets} in a new Build({ targets: […] }) of @zukhruf/git-hooks that runs 'build'; add what its Builds lack by hand, or a bump that breaks the lint or the typecheck can reach the remote (ADR 0033).`;

test('a Build with a lint gets the targets that the hook lacks', async () => {
  const added = "'typecheck'";
  const tree = await initializedTree();
  const hook = (text: string) =>
    `import { Build, prePush } from '@zukhruf/git-hooks';\n\nawait prePush([${text}]);\n`;
  tree.write(path, hook("new Build({ targets: ['build', 'lint', 'test'] })"));

  const { nextSteps } = await proveLintAndTypecheckBeforePush(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    hook("new Build({ targets: ['typecheck', 'build', 'lint', 'test'] })"),
  );
  assert.deepEqual(nextSteps, [
    `prove-lint-and-typecheck-before-push: ${path} builds ${added}`,
  ]);
});

test('a hook with targets in a variable stays, with a next step', async () => {
  const hook = `import { Build, prePush } from '@zukhruf/git-hooks';
const targets = ['build'];
await prePush([new Build({ targets })]);
`;
  const tree = generatorTree();
  tree.write(path, hook);

  const { nextSteps } = await proveLintAndTypecheckBeforePush(tree);

  assert.equal(tree.read(path, 'utf8'), hook);
  assert.deepEqual(nextSteps, [stays("'lint', 'typecheck'")]);
});

test('a hook whose Builds name both targets, in any order and in two steps, stays with no next step', async () => {
  const tree = generatorTree();
  const hook = `import { Build, prePush } from '@zukhruf/git-hooks';
await prePush([new Build({ targets: ['typecheck'] }), new Build({ targets: ['build', 'lint'] })]);
`;
  tree.write(path, hook);

  const { nextSteps } = await proveLintAndTypecheckBeforePush(tree);

  assert.equal(tree.read(path, 'utf8'), hook);
  assert.deepEqual(nextSteps, []);
});
