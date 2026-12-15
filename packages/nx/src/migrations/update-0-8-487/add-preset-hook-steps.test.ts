import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import {
  changes,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import addPresetHookSteps from './add-preset-hook-steps.ts';

const prePushPath = '.husky/pre-push.ts';

const commitMsgPath = '.husky/commit-msg.ts';

/** The hook as `init` wrote it before ADR 0033, by its path. */
const before = {
  [prePushPath]: `#!/usr/bin/env node
// .husky/pre-push is a link to this file.
import { Build, MergeUpstream, prePush } from '@zukhruf/git-hooks';

await prePush([
  new MergeUpstream(),
  new Build({ env: { NODE_ENV: 'production' } }),
]);
`,
  [commitMsgPath]: `#!/usr/bin/env node
// .husky/commit-msg is a link to this file.
import { NxReleaseScope, commitMsg } from '@zukhruf/git-hooks';

await commitMsg([new NxReleaseScope()]);
`,
};

/** The code of a hook without its comments, which init words as it likes. */
function code(tree: Tree, path: string): string {
  return (tree.read(path, 'utf8') ?? '')
    .split('\n')
    .filter((line) => !line.startsWith('//'))
    .join('\n');
}

test('the hooks that init wrote before get the steps that init wrote at 0.8.487', async () => {
  const tree = await initializedTree();
  tree.write(prePushPath, before[prePushPath]);
  tree.write(commitMsgPath, before[commitMsgPath]);

  const logs = await captureLogs(() => addPresetHookSteps(tree));

  assert.equal(
    code(tree, prePushPath),
    `#!/usr/bin/env node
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
`,
  );
  assert.equal(
    code(tree, commitMsgPath),
    `#!/usr/bin/env node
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
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `add-preset-hook-steps: ${prePushPath} runs new NewestRelease({ scope: '@zukhruf' })`,
      `add-preset-hook-steps: ${commitMsgPath} runs new NoBreakingChange(), new NoAttributionTrailer()`,
    ],
  );
});

test('NewestRelease goes first in a pre-push with no MergeUpstream, before Build', async () => {
  const tree = await initializedTree();
  tree.write(
    prePushPath,
    `#!/usr/bin/env -S node --conditions=@zukhruf/source
import { Build, prePush } from '@zukhruf/git-hooks';

await prePush([new Build({ targets: ['lint', 'typecheck', 'build'] })]);
`,
  );

  await captureLogs(() => addPresetHookSteps(tree));

  assert.equal(
    tree.read(prePushPath, 'utf8'),
    `#!/usr/bin/env -S node --conditions=@zukhruf/source
import { Build, NewestRelease, prePush } from '@zukhruf/git-hooks';

await prePush([
  new NewestRelease({ scope: '@zukhruf' }),
  new Build({ targets: ['lint', 'typecheck', 'build'] }),
]);
`,
  );
});

test('a commit-msg that has one of the steps gets only the other, last', async () => {
  const tree = await initializedTree();
  tree.write(
    commitMsgPath,
    `#!/usr/bin/env node
import { NoBreakingChange, NxReleaseScope, commitMsg } from '@zukhruf/git-hooks';

await commitMsg([new NoBreakingChange(), new NxReleaseScope()]);
`,
  );

  await captureLogs(() => addPresetHookSteps(tree));

  assert.equal(
    tree.read(commitMsgPath, 'utf8'),
    `#!/usr/bin/env node
import {
  NoAttributionTrailer,
  NoBreakingChange,
  NxReleaseScope,
  commitMsg,
} from '@zukhruf/git-hooks';

await commitMsg([
  new NoBreakingChange(),
  new NxReleaseScope(),
  new NoAttributionTrailer(),
]);
`,
  );
});

test('hooks that name every step already stay as they are', async () => {
  const tree = await initializedTree();
  const prePush = `#!/usr/bin/env node
import { Build, NewestRelease, prePush } from '@zukhruf/git-hooks';

await prePush([new Build(), new NewestRelease({ scope: '@acme' })]);
`;
  const commitMsg = `#!/usr/bin/env node
import {
  NoAttributionTrailer,
  NoBreakingChange,
  commitMsg,
} from '@zukhruf/git-hooks';

await commitMsg([new NoAttributionTrailer(), new NoBreakingChange()]);
`;
  tree.write(prePushPath, prePush);
  tree.write(commitMsgPath, commitMsg);

  const logs = await captureLogs(() => addPresetHookSteps(tree));

  assert.equal(tree.read(prePushPath, 'utf8'), prePush);
  assert.equal(tree.read(commitMsgPath, 'utf8'), commitMsg);
  assert.equal(logs.info.length, 0);
  assert.equal(logs.warn.length, 0);
});

test('a second run changes nothing', async () => {
  const tree = await initializedTree();
  tree.write(prePushPath, before[prePushPath]);
  tree.write(commitMsgPath, before[commitMsgPath]);
  await captureLogs(() => addPresetHookSteps(tree));
  const once = {
    prePush: tree.read(prePushPath, 'utf8'),
    commitMsg: tree.read(commitMsgPath, 'utf8'),
  };

  await captureLogs(() => addPresetHookSteps(tree));

  assert.equal(tree.read(prePushPath, 'utf8'), once.prePush);
  assert.equal(tree.read(commitMsgPath, 'utf8'), once.commitMsg);
});

test('a repo with no hooks gets none', async () => {
  const tree = generatorTree();
  const changed = changes(tree);

  await addPresetHookSteps(tree);

  assert.equal(tree.exists(prePushPath), false);
  assert.equal(tree.exists(commitMsgPath), false);
  assert.deepEqual(changes(tree), changed);
});

test('a hook with no commitMsg of @zukhruf/git-hooks stays and is logged', async () => {
  const tree = await initializedTree();
  const hook = `#!/usr/bin/env node
import { execSync } from 'node:child_process';

execSync('npx commitlint --edit', { stdio: 'inherit' });
`;
  tree.write(commitMsgPath, hook);

  const logs = await captureLogs(() => addPresetHookSteps(tree));

  assert.equal(tree.read(commitMsgPath, 'utf8'), hook);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `add-preset-hook-steps: ${commitMsgPath} has no commitMsg([…]) of @zukhruf/git-hooks, so it stays; add new NoBreakingChange(), new NoAttributionTrailer() to its steps by hand (ADR 0033).`,
    ],
  );
});
