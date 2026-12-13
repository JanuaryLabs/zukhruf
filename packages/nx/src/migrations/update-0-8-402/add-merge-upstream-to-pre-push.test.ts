import '../../testing/temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { logger } from '@nx/devkit';

import {
  changes,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import addMergeUpstreamToPrePush from './add-merge-upstream-to-pre-push.ts';

const path = '.husky/pre-push.ts';

const header = `#!/usr/bin/env node
// .husky/pre-push is a link to this file. Build builds each pushed commit in
// its own snapshot, never the working tree. NODE_ENV is set for the tools, so a
// shell that sets another value builds the same.
`;

test('the pre-push.ts that init wrote before gets the one init wrote at 0.8.402', async (t) => {
  const tree = await initializedTree();
  tree.write(
    path,
    `${header}import { Build, prePush } from '@zukhruf/git-hooks';

await prePush([new Build({ env: { NODE_ENV: 'production' } })]);
`,
  );

  const info = t.mock.method(logger, 'info', () => {});

  await addMergeUpstreamToPrePush(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `${header}import { Build, MergeUpstream, prePush } from '@zukhruf/git-hooks';

await prePush([
  new MergeUpstream(),
  new Build({ env: { NODE_ENV: 'production' } }),
]);
`,
  );
  assert.deepEqual(
    info.mock.calls.map((call) => call.arguments[0]),
    [`add-merge-upstream-to-pre-push: ${path} runs new MergeUpstream() first`],
  );
});

test('MergeUpstream goes before each step of a hook with several, which keep their order', async (t) => {
  const tree = await initializedTree();
  tree.write(
    path,
    `#!/usr/bin/env node
import { Build, NewestRelease, prePush } from '@zukhruf/git-hooks';

await prePush([
  new NewestRelease({ scope: '@zukhruf' }),
  new Build({
    targets: ['lint', 'typecheck', 'build'],
    env: { NODE_ENV: 'production' },
  }),
]);
`,
  );

  t.mock.method(logger, 'info', () => {});

  await addMergeUpstreamToPrePush(tree);

  assert.equal(
    tree.read(path, 'utf8'),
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
  new Build({
    targets: ['lint', 'typecheck', 'build'],
    env: { NODE_ENV: 'production' },
  }),
]);
`,
  );
});

test('a hook that runs its source condition gets MergeUpstream first', async (t) => {
  const tree = await initializedTree();
  tree.write(
    path,
    `#!/usr/bin/env -S node --conditions=@zukhruf/source
import { Build, prePush } from '@zukhruf/git-hooks';

await prePush([new Build({ targets: ['lint', 'typecheck', 'build'] })]);
`,
  );

  t.mock.method(logger, 'info', () => {});

  await addMergeUpstreamToPrePush(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `#!/usr/bin/env -S node --conditions=@zukhruf/source
import { Build, MergeUpstream, prePush } from '@zukhruf/git-hooks';

await prePush([
  new MergeUpstream(),
  new Build({ targets: ['lint', 'typecheck', 'build'] }),
]);
`,
  );
});

test('a hook that names MergeUpstream already stays as it is', async (t) => {
  const tree = await initializedTree();
  const hook = `${header}import { Build, MergeUpstream, prePush } from '@zukhruf/git-hooks';

await prePush([new Build(), new MergeUpstream()]);
`;
  tree.write(path, hook);

  const info = t.mock.method(logger, 'info', () => {});
  const warn = t.mock.method(logger, 'warn', () => {});

  await addMergeUpstreamToPrePush(tree);

  assert.equal(tree.read(path, 'utf8'), hook);
  assert.equal(info.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 0);
});

test('a repo with no pre-push.ts gets none', async () => {
  const tree = generatorTree();
  const before = changes(tree);

  await addMergeUpstreamToPrePush(tree);

  assert.equal(tree.exists(path), false);
  assert.deepEqual(changes(tree), before);
});

test('a hook with no prePush of @zukhruf/git-hooks stays and is logged', async (t) => {
  const tree = await initializedTree();
  const hook = `#!/usr/bin/env node
import { execSync } from 'node:child_process';

execSync('npx nx affected -t build', { stdio: 'inherit' });
`;
  tree.write(path, hook);

  const warn = t.mock.method(logger, 'warn', () => {});

  await addMergeUpstreamToPrePush(tree);

  assert.equal(tree.read(path, 'utf8'), hook);
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments[0]),
    [
      `add-merge-upstream-to-pre-push: ${path} has no prePush([…]) of @zukhruf/git-hooks, so it stays; add new MergeUpstream() as its first step by hand (git-hooks ADR 0008).`,
    ],
  );
});
