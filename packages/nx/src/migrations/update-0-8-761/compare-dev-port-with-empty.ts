import { type Tree, formatFiles, joinPathFragments } from '@nx/devkit';

import { devPortTs } from '../../generators/react-app/files.ts';
import { projectRootsWith } from '../workspace.ts';

const generatedPort =
  /^ {6}port: underPortless && process\.env\.PORT \? Number\(process\.env\.PORT\) : (\d+),\n/m;

/**
 * #10109. The strict rules of @zukhruf/eslint refuse the condition that
 * react-app wrote for the port of the dev server. The port that a person put
 * in place of 5173 stays, and a line in another form is the person's own.
 */
export default async function compareDevPortWithEmpty(
  tree: Tree,
): Promise<void> {
  for (const root of projectRootsWith(tree, 'vite.config.ts')) {
    const path = joinPathFragments(root, 'vite.config.ts');
    const content = tree.read(path, 'utf-8') ?? '';
    const edited = content.replace(generatedPort, (_, port: string) =>
      devPortTs(Number(port)),
    );
    if (edited !== content) tree.write(path, edited);
  }
  await formatFiles(tree);
}
