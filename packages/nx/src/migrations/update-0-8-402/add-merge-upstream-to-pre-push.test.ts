import assert from 'node:assert/strict';
import { test } from 'node:test';

import { initializedTree } from '../../testing/generator-tree.ts';
import addMergeUpstreamToPrePush from './add-merge-upstream-to-pre-push.ts';

const path = '.husky/pre-push.ts';

test('a hook with no prePush of @zukhruf/git-hooks stays and is named in a next step', async () => {
  const tree = await initializedTree();
  const hook = `#!/usr/bin/env node
import { execSync } from 'node:child_process';

execSync('npx nx affected -t build', { stdio: 'inherit' });
`;
  tree.write(path, hook);

  const { nextSteps } = await addMergeUpstreamToPrePush(tree);

  assert.equal(tree.read(path, 'utf8'), hook);
  assert.deepEqual(nextSteps, [
    `add-merge-upstream-to-pre-push: ${path} has no prePush([…]) of @zukhruf/git-hooks, so it stays; add new MergeUpstream() as its first step by hand (git-hooks ADR 0008).`,
  ]);
});
