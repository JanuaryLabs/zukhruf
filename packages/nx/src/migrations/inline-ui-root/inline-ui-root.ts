import { type Tree, joinPathFragments } from '@nx/devkit';
import * as ts from 'typescript';

import { constantUiMountCode } from '../../generators/pair/files.ts';
import { namesIn } from '../stop-backends-with-shutdown/server-source.ts';
import { migrateBackends } from '../workspace.ts';

const name = 'inline-ui-root';

// Frozen: a later change of the templates must not change what this migration writes.
const inlineMountCode = `if (process.env.UI_ROOT !== undefined) {
  await (
    await import('./routes/ui.route.ts')
  ).default(app, process.env.UI_ROOT);
}`;

const renamesUiRoot =
  /^[ \t]*(?:export )?const \w+(?:: string \| undefined)?\s*=\s*process\.env(?:\.UI_ROOT|\[['"]UI_ROOT['"]\])\s*(?:;|$)/m;

/**
 * #11894: src/app.ts of a paired backend reads process.env.UI_ROOT with no
 * constant between, which zukhruf/no-process-env-alias refuses.
 */
export default async function inlineUiRoot(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(tree, name, (root) => {
    const path = joinPathFragments(root, 'src/app.ts');
    const app = tree.read(path, 'utf-8');
    if (app === null) return [];
    const moved = inlineMount(path, app);
    if (moved !== app) tree.write(path, moved);
    return renamesUiRoot.test(moved)
      ? [
          `${path} keeps a constant for UI_ROOT, because pair did not write it or another line reads it too. By hand: read process.env.UI_ROOT in its place, in the check and in the call, and remove the constant`,
        ]
      : [];
  });
}

/** The app with the mount that has no constant, or as it is when it has other lines, or reads the constant elsewhere too. */
function inlineMount(path: string, app: string): string {
  const moved = app.replace(constantUiMountCode, () => inlineMountCode);
  const file = ts.createSourceFile(path, moved, ts.ScriptTarget.Latest, true);
  return namesIn(file, ['uiRoot']).length === 0 ? moved : app;
}
