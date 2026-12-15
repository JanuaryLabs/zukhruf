import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

import { normalizePath } from '@nx/devkit';

/**
 * Where a file stands for the inputs of a target. Nx hashes a file of the
 * workspace's own source by its path, keys a package under `node_modules` by
 * its lockfile node, and hashes no file outside the workspace (#7054).
 */
export type WorkspaceInput =
  | { readonly kind: 'source'; readonly input: string }
  | { readonly kind: 'installed' }
  | { readonly kind: 'outside' };

/**
 * Tells a file of the workspace's own source, with its `{workspaceRoot}/…`
 * input, from a file under `node_modules` and from a file outside the
 * workspace. `path` is a real path, as Node gives a resolved module.
 */
export function workspaceInput(
  workspaceRoot: string,
  path: string,
): WorkspaceInput {
  const file = relative(realpathSync(workspaceRoot), path);
  if (file.split(sep).includes('node_modules')) {
    return { kind: 'installed' };
  }
  if (file.startsWith('..') || isAbsolute(file)) {
    return { kind: 'outside' };
  }
  return { kind: 'source', input: `{workspaceRoot}/${normalizePath(file)}` };
}
