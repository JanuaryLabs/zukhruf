import {
  type NxJsonConfiguration,
  type Tree,
  formatFiles,
  readJson,
} from '@nx/devkit';

import { addMaxCacheSize } from '../../generators/init/nx-json.ts';
import { ranInit, updateJsonIfChanged } from '../workspace.ts';

/**
 * #6692, ADR 0024: a repo whose nx.json init wrote gets the cache cap of init.
 * A cap that is there stays.
 */
export default async function addMaxCacheSizeMigration(
  tree: Tree,
): Promise<void> {
  if (!ranInit(tree)) return;
  updateJsonIfChanged(
    tree,
    'nx.json',
    readJson<NxJsonConfiguration>(tree, 'nx.json'),
    addMaxCacheSize,
  );
  await formatFiles(tree);
}
