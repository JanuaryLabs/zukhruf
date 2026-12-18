import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  changes,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import mergeNewestReleaseScopes from './merge-newest-release-scopes.ts';

const prePushPath = '.husky/pre-push.ts';

test("the pre-push that init wrote before gets NewestRelease's scopes in place of its scope", async () => {
  const tree = await initializedTree();
  tree.write(
    prePushPath,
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
    targets: ['build', 'api-report'],
    env: { NODE_ENV: 'production' },
  }),
]);
`,
  );

  const logs = await captureLogs(() => mergeNewestReleaseScopes(tree));

  assert.equal(
    tree.read(prePushPath, 'utf8'),
    `#!/usr/bin/env node
import {
  Build,
  MergeUpstream,
  NewestRelease,
  prePush,
} from '@zukhruf/git-hooks';

await prePush([
  new MergeUpstream(),
  new NewestRelease({ scopes: ['@zukhruf'] }),
  new Build({
    targets: ['build', 'api-report'],
    env: { NODE_ENV: 'production' },
  }),
]);
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `merge-newest-release-scopes: ${prePushPath} runs new NewestRelease({ scopes: ['@zukhruf'] })`,
    ],
  );
});

test('NewestRelease steps next to each other become one step with their scopes in order, at the place of the first, with the comments above the later ones', async () => {
  const tree = await initializedTree();
  tree.write(
    prePushPath,
    `#!/usr/bin/env node
import { Build, MergeUpstream, NewestRelease, prePush } from '@zukhruf/git-hooks';

await prePush([
  new MergeUpstream(),
  new NewestRelease({ scope: '@zukhruf' }),
  // elt asks @zukhruf with ^ ranges.
  new NewestRelease({ scope: '@eltjs' }),
  // The push is the only gate that runs the tests.
  new Build({ targets: ['build', 'test'] }),
]);
`,
  );

  const logs = await captureLogs(() => mergeNewestReleaseScopes(tree));

  assert.equal(
    tree.read(prePushPath, 'utf8'),
    `#!/usr/bin/env node
import {
  Build,
  MergeUpstream,
  NewestRelease,
  prePush,
} from '@zukhruf/git-hooks';

await prePush([
  new MergeUpstream(),
  // elt asks @zukhruf with ^ ranges.
  new NewestRelease({ scopes: ['@zukhruf', '@eltjs'] }),
  // The push is the only gate that runs the tests.
  new Build({ targets: ['build', 'test'] }),
]);
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `merge-newest-release-scopes: ${prePushPath} runs new NewestRelease({ scopes: ['@zukhruf', '@eltjs'] })`,
    ],
  );
});

test('NewestRelease steps with another step between them each get scopes and stay apart', async () => {
  const tree = await initializedTree();
  tree.write(
    prePushPath,
    `#!/usr/bin/env node
import { Build, NewestRelease as Bump, prePush } from '@zukhruf/git-hooks';

await prePush([
  new Bump({ scope: '@zukhruf' }),
  new Build(),
  new Bump({ scopes: ['@eltjs'] }),
  new Bump({ scope: '@sdk-it' }),
]);
`,
  );

  await captureLogs(() => mergeNewestReleaseScopes(tree));

  assert.equal(
    tree.read(prePushPath, 'utf8'),
    `#!/usr/bin/env node
import { Build, NewestRelease as Bump, prePush } from '@zukhruf/git-hooks';

await prePush([
  new Bump({ scopes: ['@zukhruf'] }),
  new Build(),
  new Bump({ scopes: ['@eltjs', '@sdk-it'] }),
]);
`,
  );
});

test('a pre-push without NewestRelease stays and is logged', async () => {
  const tree = await initializedTree();
  const hook = `#!/usr/bin/env node
import { Build, prePush } from '@zukhruf/git-hooks';

await prePush([new Build()]);
`;
  tree.write(prePushPath, hook);

  const logs = await captureLogs(() => mergeNewestReleaseScopes(tree));

  assert.equal(tree.read(prePushPath, 'utf8'), hook);
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `merge-newest-release-scopes: ${prePushPath} has no new NewestRelease(…) of @zukhruf/git-hooks, so it stays.`,
    ],
  );
});

test('a shorthand scope and a quoted scope key each become scopes', async () => {
  const tree = await initializedTree();
  tree.write(
    prePushPath,
    `#!/usr/bin/env node
import { Build, NewestRelease, prePush } from '@zukhruf/git-hooks';

const scope = '@zukhruf';
await prePush([
  new NewestRelease({ scope }),
  new Build(),
  new NewestRelease({ 'scope': '@eltjs' }),
]);
`,
  );

  await captureLogs(() => mergeNewestReleaseScopes(tree));

  assert.equal(
    tree.read(prePushPath, 'utf8'),
    `#!/usr/bin/env node
import { Build, NewestRelease, prePush } from '@zukhruf/git-hooks';

const scope = '@zukhruf';
await prePush([
  new NewestRelease({ scopes: [scope] }),
  new Build(),
  new NewestRelease({ scopes: ['@eltjs'] }),
]);
`,
  );
});

test('merged steps keep every comment, a comment after an earlier step on its line too, above the merged step in source order', async () => {
  const tree = await initializedTree();
  tree.write(
    prePushPath,
    `#!/usr/bin/env node
import { NewestRelease, prePush } from '@zukhruf/git-hooks';

await prePush([
  // The scopes move in this order.
  new NewestRelease({ scope: '@zukhruf' }), // zukhruf first
  // elt asks @zukhruf with ^ ranges.
  new NewestRelease({ scope: '@eltjs' /* elt second */ }), // then elt
]);
`,
  );

  await captureLogs(() => mergeNewestReleaseScopes(tree));

  assert.equal(
    tree.read(prePushPath, 'utf8'),
    `#!/usr/bin/env node
import { NewestRelease, prePush } from '@zukhruf/git-hooks';

await prePush([
  // The scopes move in this order.
  // zukhruf first
  // elt asks @zukhruf with ^ ranges.
  /* elt second */
  new NewestRelease({ scopes: ['@zukhruf', '@eltjs'] }), // then elt
]);
`,
  );
});

test('a NewestRelease of a shape that the migration does not read throws with its file and line and the edit to make by hand, and writes nothing', async () => {
  const tree = await initializedTree();
  const hook = `#!/usr/bin/env node
import { NewestRelease, prePush } from '@zukhruf/git-hooks';

const options = { scope: '@eltjs' } as const;
await prePush([
  new NewestRelease({ scope: '@zukhruf' }),
  new NewestRelease(options),
  new NewestRelease({ ...options }),
]);
`;
  tree.write(prePushPath, hook);
  const changed = changes(tree);

  await assert.rejects(
    captureLogs(() => mergeNewestReleaseScopes(tree)),
    {
      message: `merge-newest-release-scopes: write each NewestRelease below as new NewestRelease({ scopes: [<scope>, …] }) by hand, since NewestRelease of @zukhruf/git-hooks takes scopes in place of scope (git-hooks ADR 0007):
  ${prePushPath}:7: new NewestRelease(options)
  ${prePushPath}:8: new NewestRelease({ ...options })`,
    },
  );

  assert.equal(tree.read(prePushPath, 'utf8'), hook);
  assert.deepEqual(changes(tree), changed);
});

test('a NewestRelease on scopes in a shape that merges with no step stays, and the step next to it gets scopes', async () => {
  const tree = await initializedTree();
  const hook = `#!/usr/bin/env node
import { NewestRelease, prePush } from '@zukhruf/git-hooks';

const scopes = ['@eltjs'] as const;
await prePush([
  new NewestRelease({ scope: '@zukhruf' }),
  new NewestRelease({ scopes }),
]);
`;
  tree.write(prePushPath, hook);

  const logs = await captureLogs(() => mergeNewestReleaseScopes(tree));

  assert.equal(
    tree.read(prePushPath, 'utf8'),
    hook.replace("({ scope: '@zukhruf' })", "({ scopes: ['@zukhruf'] })"),
  );
  assert.deepEqual(logs.warn, []);
});

test('a second run changes nothing and logs nothing', async () => {
  const tree = await initializedTree();
  tree.write(
    prePushPath,
    `#!/usr/bin/env node
import { NewestRelease, prePush } from '@zukhruf/git-hooks';

await prePush([
  new NewestRelease({ scope: '@zukhruf' }),
  new NewestRelease({ scope: '@eltjs' }),
]);
`,
  );
  await captureLogs(() => mergeNewestReleaseScopes(tree));
  const once = tree.read(prePushPath, 'utf8');

  const logs = await captureLogs(() => mergeNewestReleaseScopes(tree));

  assert.equal(tree.read(prePushPath, 'utf8'), once);
  assert.deepEqual(logs.info, []);
  assert.deepEqual(logs.warn, []);
});

test('a repo with no pre-push gets none', async () => {
  const tree = generatorTree();
  const changed = changes(tree);

  await mergeNewestReleaseScopes(tree);

  assert.equal(tree.exists(prePushPath), false);
  assert.deepEqual(changes(tree), changed);
});
