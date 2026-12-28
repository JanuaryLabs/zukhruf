import { type NxJsonConfiguration, type Tree, updateJson } from '@nx/devkit';

import { addMissingKeys } from './add-keys.ts';
import { updateTargetDefault } from './init/nx-json.ts';

export const portlessProxyEnv = {
  PORTLESS_UNPRIVILEGED: '1',
  PORTLESS_HTTPS: '1',
};

/**
 * One portless proxy serves every app on the machine, and the target that
 * starts it sets its mode. PORTLESS_UNPRIVILEGED starts it without sudo, so an
 * agent with no TTY can. PORTLESS_HTTPS keeps it on HTTPS: a stopped
 * unprivileged proxy otherwise restarts on plain HTTP, and the generated
 * wiring expects https (the portless origin in ALLOWED_ORIGINS of a backend). No
 * PORTLESS_TLD: localhost is the default, and a set TLD replaces the TLDs that
 * another repo's proxy saved. A key that is there stays (#4768, #4786).
 */
export function addPortlessProxyEnv(nxJson: NxJsonConfiguration): void {
  updateTargetDefault(nxJson, 'portless', (entry) => ({
    ...entry,
    options: {
      ...entry.options,
      env: addMissingKeys(entry.options?.env, portlessProxyEnv),
    },
  }));
}

/** Gives nx.json the proxy settings, which each writer of a portless target calls. */
export function configurePortlessProxy(tree: Tree): void {
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    addPortlessProxyEnv(nxJson);
    return nxJson;
  });
}
