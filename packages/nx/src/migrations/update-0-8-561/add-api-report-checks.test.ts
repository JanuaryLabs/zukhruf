import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type NxJsonConfiguration, type Tree, updateJson } from '@nx/devkit';

import { initializedTree } from '../../testing/generator-tree.ts';
import addApiReportChecks from './add-api-report-checks.ts';

const prePushPath = '.husky/pre-push.ts';

const commitMsgPath = '.husky/commit-msg.ts';

const prePush = `#!/usr/bin/env node
import {
  Build,
  MergeUpstream,
  NewestRelease,
  prePush,
} from '@zukhruf/git-hooks';

await prePush([
  new MergeUpstream(),
  new NewestRelease({ scope: '@zukhruf' }),
  new Build({ env: { NODE_ENV: 'production' } }),
]);
`;

const commitMsg = `#!/usr/bin/env node
import {
  NoAttributionTrailer,
  NoBreakingChange,
  NxReleaseScope,
  commitMsg,
} from '@zukhruf/git-hooks';

await commitMsg([
  new NxReleaseScope(),
  new NoBreakingChange(),
  new NoAttributionTrailer(),
]);
`;

/**
 * A workspace as init wrote it at 0.8.487: its hooks, an nx.json with no
 * api-report plugin and a .prettierignore with no API reports.
 */
async function olderTree(): Promise<Tree> {
  const tree = await initializedTree();
  tree.write(prePushPath, prePush);
  tree.write(commitMsgPath, commitMsg);
  updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => ({
    ...nxJson,
    plugins: (nxJson.plugins ?? []).filter(
      (entry) => entry !== '@zukhruf/nx/api-report',
    ),
  }));
  tree.write(
    '.prettierignore',
    (tree.read('.prettierignore', 'utf8') ?? '').replace(
      '**/etc/*.api.md\n',
      '',
    ),
  );
  return tree;
}

test('a commit-msg that names some of the steps gets only the others, last', async () => {
  const tree = await olderTree();
  tree.write(
    commitMsgPath,
    `#!/usr/bin/env node
import { FixTest, NxReleaseScope, commitMsg } from '@zukhruf/git-hooks';

await commitMsg([new FixTest(), new NxReleaseScope()]);
`,
  );
  await addApiReportChecks(tree);

  assert.equal(
    tree.read(commitMsgPath, 'utf8'),
    `#!/usr/bin/env node
import {
  ConsumerItems,
  FixTest,
  NxReleaseScope,
  ReleaseType,
  commitMsg,
} from '@zukhruf/git-hooks';

await commitMsg([
  new FixTest(),
  new NxReleaseScope(),
  new ReleaseType(),
  new ConsumerItems(),
]);
`,
  );
});

test('a commit-msg with no commitMsg of @zukhruf/git-hooks stays and is named in a next step', async () => {
  const tree = await olderTree();
  const hook = `#!/usr/bin/env node
import { execSync } from 'node:child_process';

execSync('npx commitlint --edit', { stdio: 'inherit' });
`;
  tree.write(commitMsgPath, hook);
  const { nextSteps } = await addApiReportChecks(tree);

  assert.equal(tree.read(commitMsgPath, 'utf8'), hook);
  assert.deepEqual(nextSteps, [
    `add-api-report-checks: ${commitMsgPath} has no commitMsg([…]) of @zukhruf/git-hooks, so it stays; add new ReleaseType(), new FixTest(), new ConsumerItems() to its steps by hand (ADR 0034).`,
    `add-api-report-checks: ${prePushPath} builds 'api-report'`,
  ]);
});

test('a pre-push whose Build targets are a variable stays and is named in a next step', async () => {
  const hook = `import { Build, prePush } from '@zukhruf/git-hooks';

const targets = ['build'];

await prePush([new Build({ targets })]);
`;
  const tree = await olderTree();
  tree.write(prePushPath, hook);
  const { nextSteps } = await addApiReportChecks(tree);

  assert.equal(tree.read(prePushPath, 'utf8'), hook);
  assert.deepEqual(nextSteps, [
    `add-api-report-checks: ${commitMsgPath} runs new ReleaseType(), new FixTest(), new ConsumerItems()`,
    `add-api-report-checks: ${prePushPath} has no new Build({ targets: […] }) of @zukhruf/git-hooks, so it stays; add 'api-report' to the targets it builds by hand (ADR 0034).`,
  ]);
});
