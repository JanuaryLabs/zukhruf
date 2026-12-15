import { type Tree, formatFiles, logger } from '@nx/devkit';

import { addHookSteps } from '../hook-steps.ts';

const name = 'add-merge-upstream-to-pre-push';

const PATH = '.husky/pre-push.ts';

const STEP = 'MergeUpstream';

/**
 * @zukhruf/git-hooks 0.8.401 adds the pre-push step MergeUpstream, which
 * merges the remote branch of HEAD's branch as git pull does and stops the
 * push once (git-hooks ADR 0008), and init's `.husky/pre-push.ts` runs it
 * first. In a repo whose `.husky/pre-push.ts` calls `prePush([…])` of
 * @zukhruf/git-hooks, `MergeUpstream` joins that import and `new
 * MergeUpstream()` becomes the first step. A hook that names MergeUpstream
 * already stays; one with no such call is logged and left.
 */
export default async function addMergeUpstreamToPrePush(
  tree: Tree,
): Promise<void> {
  const result = addHookSteps(tree, {
    path: PATH,
    call: 'prePush',
    steps: [{ name: STEP, call: `new ${STEP}()` }],
    place: 'first',
  });
  if (result.kind === 'no-call') {
    logger.warn(
      `${name}: ${PATH} has no prePush([…]) of @zukhruf/git-hooks, so it stays; add new ${STEP}() as its first step by hand (git-hooks ADR 0008).`,
    );
  } else if (result.kind === 'added') {
    logger.info(`${name}: ${PATH} runs new ${STEP}() first`);
    await formatFiles(tree);
  }
}
