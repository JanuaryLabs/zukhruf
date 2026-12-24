import { type Tree, formatFiles, readJson } from '@nx/devkit';

import { keepSideEffectImportsInPlace } from '../../generators/init/files.ts';
import { ranInit, updateJsonIfChanged } from '../workspace.ts';

/**
 * #7213: the root .prettierrc of a repo whose nx.json init wrote keeps each
 * side-effect import where it is, as the .prettierrc of init does now. A value
 * that is there stays, and a repo with no .prettierrc gets none.
 */
export default async function keepSideEffectImportsInPlaceMigration(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  if (!ranInit(tree) || !tree.exists('.prettierrc')) return { nextSteps: [] };
  // A .prettierrc rewritten as YAML lost the shape init wrote (ADR 0017
  // decision 5): it is a next step and left as is, since a throw here stops the
  // pre-push bump of every repo that runs this migration (#7210).
  try {
    JSON.parse(tree.read('.prettierrc', 'utf8') ?? '');
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return {
      nextSteps: [
        'keep-side-effect-imports-in-place: .prettierrc is not the JSON that init writes, so add "importOrderSideEffects": false to it by hand (#7213).',
      ],
    };
  }
  updateJsonIfChanged(
    tree,
    '.prettierrc',
    readJson<Record<string, unknown>>(tree, '.prettierrc'),
    keepSideEffectImportsInPlace,
  );
  await formatFiles(tree);
  return { nextSteps: [] };
}
