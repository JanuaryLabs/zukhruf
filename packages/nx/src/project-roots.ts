import { basename, dirname, join } from 'node:path';

import { readJsonFile } from '@nx/devkit';
import {
  buildPackageJsonPatterns,
  buildPackageJsonWorkspacesMatcher,
} from '@nx/devkit/internal';

/**
 * Any root that a plugin returns becomes a project, and no plugin hook
 * receives the projects that Nx found. So each area selects roots with the
 * rule and the matcher of Nx's own package.json plugin: each folder with a
 * `project.json`, and a `package.json` folder only when the package-manager
 * workspace globs match it (ADR 0003). Gives the `project.json` or
 * `package.json` file of each root.
 */
export function projectRootFiles(
  configFiles: readonly string[],
  workspaceRoot: string,
): string[] {
  const projectJsonRoots = new Set(
    configFiles
      .filter((file) => basename(file) === 'project.json')
      .map((file) => dirname(file)),
  );
  const isInWorkspaces = buildPackageJsonWorkspacesMatcher(
    buildPackageJsonPatterns(workspaceRoot, (file: string) =>
      readJsonFile<object>(join(workspaceRoot, file)),
    ),
  );
  return configFiles.filter((file) =>
    basename(file) === 'project.json'
      ? true
      : !projectJsonRoots.has(dirname(file)) && isInWorkspaces(file),
  );
}

/**
 * The project root that owns a folder: the folder itself or its nearest
 * parent in `roots`. A file belongs to the nearest project root above it.
 */
export function nearestRoot(
  roots: ReadonlySet<string>,
  folder: string,
): string | undefined {
  if (roots.has(folder)) {
    return folder;
  }
  return folder === '.' ? undefined : nearestRoot(roots, dirname(folder));
}
