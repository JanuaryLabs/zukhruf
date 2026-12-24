import {
  type NxJsonConfiguration,
  type PluginConfiguration,
  type Tree,
  updateJson,
} from '@nx/devkit';

import {
  addGeneratedSourceDefaults,
  mergeGeneratorDefaults,
  pluginName,
  unique,
} from '../../init/nx-json.ts';
import { addPortlessProxyEnv } from '../../portless-env.ts';
import type { ServerBuild } from '../server-build/contract.ts';

/** The plugin that @nx/node registers to infer serve from a tsx header. */
export const tsxPlugin = '@nx/js/tsx';

/** The plugin that infers serve from the `#!/usr/bin/env node` header of src/server.ts. */
const nodeScriptsPlugin = '@nx/js/node';

/** The plugin entries with @nx/js/node at the end, as @nx/node registers it, unless an entry registers it already. */
export function registerNodeScripts(
  entries: PluginConfiguration[],
): PluginConfiguration[] {
  return entries.some((entry) => pluginName(entry) === nodeScriptsPlugin)
    ? entries
    : [...entries, nodeScriptsPlugin];
}

/**
 * `plugins` are from before @nx/node ran: it adds @nx/js/tsx for esbuild, and
 * for tsc a second @nx/js/typescript that infers a `build`; neither is used.
 */
export function mergeNodeNxJson(
  tree: Tree,
  plugins: PluginConfiguration[],
  bundler: ServerBuild['nxBundler'],
): void {
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.plugins = registerNodeScripts(plugins);
    addGeneratedSourceDefaults(nxJson);
    addPortlessProxyEnv(nxJson);
    // sdk-it.config.ts imports the root CLI, and openapi.ts the root
    // @sdk-it/openapi. manifest/dependency-checks asks the app to declare what
    // a production file imports, and the image would install both.
    nxJson.namedInputs ??= {};
    nxJson.namedInputs['production'] = unique([
      ...(nxJson.namedInputs['production'] ?? ['default']),
      '!{projectRoot}/sdk-it.config.{js,ts,mjs,mts}',
      '!{projectRoot}/openapi.ts',
    ]);
    nxJson.generators = mergeGeneratorDefaults(nxJson.generators, '@nx/node', {
      application: {
        framework: 'none',
        bundler,
        linter: 'eslint',
        unitTestRunner: 'none',
        e2eTestRunner: 'none',
        docker: false,
      },
    });
    return nxJson;
  });
}
