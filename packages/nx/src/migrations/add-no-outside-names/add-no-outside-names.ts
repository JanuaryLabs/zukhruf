import { type Tree, formatFiles } from '@nx/devkit';

import { addHookSteps, stepCalls } from '../hook-steps.ts';

const name = 'add-no-outside-names';

const path = '.husky/commit-msg.ts';

/**
 * #10499: a commit may name only the repos that its repo depends on, so the
 * commit-msg hook of each repo runs NoOutsideNames after its other steps, as
 * init writes it. A hook with no `commitMsg([…])` of @zukhruf/git-hooks stays
 * and is a next step.
 */
export default async function addNoOutsideNames(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const result = addHookSteps(tree, {
    path,
    call: 'commitMsg',
    steps: [{ name: 'NoOutsideNames', call: 'new NoOutsideNames()' }],
    place: 'last',
  });
  switch (result.kind) {
    case 'unchanged':
      return { nextSteps: [] };
    case 'no-call':
      return {
        nextSteps: [
          `${name}: ${path} has no commitMsg([…]) of @zukhruf/git-hooks, so it stays; add ${stepCalls(result.steps)} to its steps by hand (#10499).`,
        ],
      };
    case 'added':
      await formatFiles(tree);
      return {
        nextSteps: [
          `${name}: ${path} runs ${stepCalls(result.steps)}, which stops a commit that names a repo that this repo does not depend on. A repo that this one really uses with no dependency in a package.json goes in its option: new NoOutsideNames({ uses: ['<its agent-backlog name>'] }) (#10499).`,
        ],
      };
  }
}
