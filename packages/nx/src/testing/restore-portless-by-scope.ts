import { basename } from 'node:path';

import { type Tree, updateJson } from '@nx/devkit';

/**
 * Gives an app of today the portless target of 0.8.857, which named it by the
 * scope of the workspace. A backend names its port of this machine too.
 */
export function restorePortlessByScope(
  tree: Tree,
  app: { root: string; scope?: string; port?: number },
): void {
  const { root, scope = 'acme', port } = app;
  const name = basename(root);
  const [appPort, target] =
    port === undefined ? ['', 'dev'] : [` --app-port ${port}`, 'serve'];
  updateJson(
    tree,
    `${root}/package.json`,
    (manifest: { nx: { targets: object } }) => {
      Object.assign(manifest.nx.targets, {
        portless: {
          command: `portless --name ${name}.${scope}${appPort} -- nx run @${scope}/${name}:${target} --output-style=stream-without-prefixes`,
        },
      });
      return manifest;
    },
  );
}
