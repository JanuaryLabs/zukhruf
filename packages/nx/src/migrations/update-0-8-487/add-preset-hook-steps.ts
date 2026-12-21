import { type Tree, formatFiles } from '@nx/devkit';

import { type HookSteps, addHookSteps, stepCalls } from '../hook-steps.ts';

const name = 'add-preset-hook-steps';

/**
 * NewestRelease right after MergeUpstream, else first; the commit-msg steps
 * last.
 */
const hooks: HookSteps[] = [
  {
    path: '.husky/pre-push.ts',
    call: 'prePush',
    steps: [
      {
        name: 'NewestRelease',
        call: "new NewestRelease({ scope: '@zukhruf' })",
      },
    ],
    place: { after: 'MergeUpstream' },
  },
  {
    path: '.husky/commit-msg.ts',
    call: 'commitMsg',
    steps: [
      { name: 'NoBreakingChange', call: 'new NoBreakingChange()' },
      { name: 'NoAttributionTrailer', call: 'new NoAttributionTrailer()' },
    ],
    place: 'last',
  },
];

/**
 * init's `.husky/pre-push.ts` runs NewestRelease({ scope: '@zukhruf' })
 * after MergeUpstream and before Build, and its `.husky/commit-msg.ts` runs
 * NoBreakingChange and NoAttributionTrailer after NxReleaseScope (ADR 0033).
 * In a repo whose hook calls `prePush([…])` or `commitMsg([…])` of
 * @zukhruf/git-hooks, each step that the hook does not name joins that import
 * and the array. A step that the hook names already stays where it is; a hook
 * with no such call is a next step and left.
 */
export default async function addPresetHookSteps(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  let changed = false;
  for (const hook of hooks) {
    const result = addHookSteps(tree, hook);
    if (result.kind === 'no-call') {
      nextSteps.push(
        `${name}: ${hook.path} has no ${hook.call}([…]) of @zukhruf/git-hooks, so it stays; add ${stepCalls(result.steps)} to its steps by hand (ADR 0033).`,
      );
    } else if (result.kind === 'added') {
      nextSteps.push(`${name}: ${hook.path} runs ${stepCalls(result.steps)}`);
      changed = true;
    }
  }
  if (changed) await formatFiles(tree);
  return { nextSteps };
}
