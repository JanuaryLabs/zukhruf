import { type NxJsonConfiguration, type Tree, formatFiles } from '@nx/devkit';

import { addMaxCacheSize } from '../../generators/init/nx-json.ts';
import { hasPlugin, updateJsonIfChanged } from '../workspace.ts';

/** The plugins that init writes, all three since its first version (e35fc327). */
const initPlugins = [
  '@zukhruf/nx/lint',
  '@zukhruf/nx/format',
  '@zukhruf/nx/test',
];

/**
 * #6692, ADR 0024: a repo whose nx.json init wrote gets the cache cap of init.
 * A cap that is there stays.
 */
export default async function addMaxCacheSizeMigration(
  tree: Tree,
): Promise<void> {
  if (!initPlugins.every((plugin) => hasPlugin(tree, plugin))) return;
  updateJsonIfChanged<NxJsonConfiguration>(tree, 'nx.json', addMaxCacheSize);
  await formatFiles(tree);
}
