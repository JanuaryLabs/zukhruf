import assert from 'node:assert/strict';
import { test } from 'node:test';

import { initializedTree } from '../../testing/generator-tree.ts';
import addNoOutsideNames from './add-no-outside-names.ts';

const path = '.husky/commit-msg.ts';

test('a commit-msg hook gets NoOutsideNames after its own steps, and a second run changes nothing', async () => {
  // Arrange
  const tree = await initializedTree();
  tree.write(
    path,
    `#!/usr/bin/env node
import { ConsumerItems, ReleaseType, commitMsg } from '@zukhruf/git-hooks';

await commitMsg([new ReleaseType(), new ConsumerItems()]);
`,
  );

  // Act
  const first = await addNoOutsideNames(tree);
  const hook = tree.read(path, 'utf8');
  const second = await addNoOutsideNames(tree);

  // Assert
  assert.equal(
    hook,
    `#!/usr/bin/env node
import {
  ConsumerItems,
  NoOutsideNames,
  ReleaseType,
  commitMsg,
} from '@zukhruf/git-hooks';

await commitMsg([new ReleaseType(), new ConsumerItems(), new NoOutsideNames()]);
`,
  );
  assert.equal(first.nextSteps.length, 1);
  assert.match(first.nextSteps[0] ?? '', /uses: \[/v);
  assert.deepEqual(second.nextSteps, []);
  assert.equal(tree.read(path, 'utf8'), hook);
});

test('a commit-msg hook that is no commitMsg of the package stays, with one next step', async () => {
  // Arrange
  const tree = await initializedTree();
  const own = '#!/bin/sh\nnpx commitlint --edit "$1"\n';
  tree.write(path, own);

  // Act
  const { nextSteps } = await addNoOutsideNames(tree);

  // Assert
  assert.equal(tree.read(path, 'utf8'), own);
  assert.deepEqual(nextSteps, [
    'add-no-outside-names: .husky/commit-msg.ts has no commitMsg([…]) of @zukhruf/git-hooks, so it stays; add new NoOutsideNames() to its steps by hand (#10499).',
  ]);
});
