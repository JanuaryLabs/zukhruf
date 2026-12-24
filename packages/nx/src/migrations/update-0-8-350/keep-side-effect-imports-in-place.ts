import { type Tree, formatFiles, readJson } from '@nx/devkit';
import { applyEdits, modify } from 'jsonc-parser';

import { keepSideEffectImportsInPlace } from '../../generators/init/files.ts';
import { ranInit } from '../workspace.ts';

const path = '.prettierrc';
const option = 'importOrderSideEffects';

/**
 * #7213: the root .prettierrc of a repo whose nx.json init wrote keeps each
 * side-effect import where it is, as the .prettierrc of init does now. A value
 * that is there stays, and a repo with no .prettierrc gets none. The option
 * goes into the text of the file, so the layout of the other options stays
 * (#7720).
 */
export default async function keepSideEffectImportsInPlaceMigration(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const before = tree.read(path, 'utf8');
  if (!ranInit(tree) || before === null) return { nextSteps: [] };
  // A .prettierrc rewritten as YAML lost the shape init wrote (ADR 0017
  // decision 5): it is a next step and left as is, since a throw here stops the
  // pre-push bump of every repo that runs this migration (#7210).
  try {
    JSON.parse(before);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return {
      nextSteps: [
        'keep-side-effect-imports-in-place: .prettierrc is not the JSON that init writes, so add "importOrderSideEffects": false to it by hand (#7213).',
      ],
    };
  }
  const config = readJson<Record<string, unknown>>(tree, path);
  const current = config[option];
  keepSideEffectImportsInPlace(config);
  if (config[option] === current) return { nextSteps: [] };
  const edits = modify(before, [option], config[option], {
    formattingOptions: { insertSpaces: true, tabSize: 2 },
    // jsonc-parser formats the whole line it inserts at. Appended, the option
    // would follow `overrides`, the last one init wrote before it, and spread
    // a one-line `overrides` over several lines.
    getInsertionIndex: () => 0,
  });
  tree.write(path, applyEdits(before, edits));
  await formatFiles(tree);
  return { nextSteps: [] };
}
