import {
  type NxJsonConfiguration,
  type Tree,
  formatFiles,
  readJson,
} from '@nx/devkit';

import { excludeDocumentationFromProduction } from '../../generators/init/nx-json.ts';
import { ranInit, updateJsonIfChanged } from '../workspace.ts';

/**
 * #7104, ADR 0023: a repo whose nx.json init wrote leaves the documentation
 * of each project out of its `production` files, as init does now, so the
 * test target keys a dependency by them.
 */
export default async function excludeDocumentationFromProductionMigration(
  tree: Tree,
): Promise<void> {
  if (!ranInit(tree)) return;
  updateJsonIfChanged(
    tree,
    'nx.json',
    readJson<NxJsonConfiguration>(tree, 'nx.json'),
    excludeDocumentationFromProduction,
  );
  await formatFiles(tree);
}
