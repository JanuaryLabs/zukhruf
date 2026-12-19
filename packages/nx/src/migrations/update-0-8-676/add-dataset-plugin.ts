import {
  type NxJsonConfiguration,
  type Tree,
  formatFiles,
  updateJson,
} from '@nx/devkit';

import { placeStandardPlugin } from '../../generators/init/nx-json.ts';
import { hasPlugin, ranInit } from '../workspace.ts';

const PLUGIN = '@zukhruf/nx/dataset';

/**
 * #9426, ADR 0037: a repo whose nx.json init wrote registers
 * `@zukhruf/nx/dataset` where init places it, right after the standard
 * plugins before it, so the plugins that generators added stay after it. A
 * repo that registers it already keeps its nx.json as it is.
 */
export default async function addDatasetPlugin(tree: Tree): Promise<void> {
  if (!ranInit(tree) || hasPlugin(tree, PLUGIN)) return;
  updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => {
    nxJson.plugins = placeStandardPlugin(nxJson.plugins ?? [], PLUGIN);
    return nxJson;
  });
  await formatFiles(tree);
}
