import { mkdir, symlink } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';

/**
 * Links each package into `folder`'s node_modules from where this package
 * resolves it, as npm installs it: @zukhruf/evlog is the workspace package.
 */
export async function linkPackages(
  folder: string,
  names: string[],
): Promise<void> {
  for (const name of names) {
    const manifest = findPackageJSON(name, import.meta.url);
    if (manifest === undefined) throw new Error(`${name} is not installed`);
    const link = join(folder, 'node_modules', name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(dirname(manifest), link);
  }
}
