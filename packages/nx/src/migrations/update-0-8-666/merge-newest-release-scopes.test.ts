import assert from 'node:assert/strict';
import { test } from 'node:test';

import { changes, initializedTree } from '../../testing/generator-tree.ts';
import mergeNewestReleaseScopes from './merge-newest-release-scopes.ts';

const prePushPath = '.husky/pre-push.ts';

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

  await mergeNewestReleaseScopes(tree);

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

  await assert.rejects(mergeNewestReleaseScopes(tree), {
    message: `merge-newest-release-scopes: write each NewestRelease below as new NewestRelease({ scopes: [<scope>, …] }) by hand, since NewestRelease of @zukhruf/git-hooks takes scopes in place of scope (git-hooks ADR 0007):
  ${prePushPath}:7: new NewestRelease(options)
  ${prePushPath}:8: new NewestRelease({ ...options })`,
  });

  assert.equal(tree.read(prePushPath, 'utf8'), hook);
  assert.deepEqual(changes(tree), changed);
});
