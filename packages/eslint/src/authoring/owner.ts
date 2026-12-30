import { dirname, relative, sep } from 'node:path';

import type { Rule } from 'eslint';

import { projectOf } from '../workspace/project-manifest.ts';
import { workspaceDependencies } from '../workspace/workspace-packages.ts';
import { workspaceRootOf } from '../workspace/workspace-root.ts';

// The owner of a rule implements what the rule sends code to: a ban of mssql
// is silent in @zukhruf/sql, which wraps mssql. A package is named by the
// `name` of the package.json of the linted file's project, so the owner is a
// fact of the rule, not an option of a host's config (docs/adr/0021).

/** Each package that owns a rule. A rule names its owners from this list. */
export const OWNERS = [
  '@testrig/sqlserver',
  'zukhruf',
  '@zukhruf/async',
  '@zukhruf/database',
  '@zukhruf/fs',
  '@zukhruf/process',
  '@zukhruf/schema-drift',
  '@zukhruf/shutdown',
  '@zukhruf/sql',
  '@zukhruf/sqlite-open',
  '@zukhruf/testing',
] as const;

export type Owner = (typeof OWNERS)[number];

/** Whether the linted file lies outside each of `packages`, the owners of a rule. */
export function outsidePackages(
  packages: readonly Owner[],
): (context: Rule.RuleContext) => boolean {
  return (context) => {
    const name = projectOf(context.physicalFilename)?.name;
    return !packages.some((owner) => owner === name);
  };
}

/**
 * Whether the linted file is other than `module`, a file of the package
 * `name` given relative to the package's folder: the owner of a rule whose
 * remedy is one module, such as the Latch of @zukhruf/async.
 */
export function outsideModule(
  name: Owner,
  module: string,
): (context: Rule.RuleContext) => boolean {
  return (context) => {
    const project = projectOf(context.physicalFilename);
    if (project?.name !== name) return true;
    const path = relative(project.root, context.physicalFilename);
    return path.split(sep).join('/') !== module;
  };
}

/**
 * Whether the linted file lies outside each workspace package that the owner
 * `name` depends on, transitively, as Nx's project graph reads the manifests.
 * Such a package can never import the owner's remedy: the import would close
 * a cycle in the build, from a shipped file and from a test alike, as
 * @zukhruf/async cannot import TemporaryFiles of @zukhruf/fs, which depends
 * on it.
 */
export function outsideDependencies(
  name: Owner,
): (context: Rule.RuleContext) => boolean {
  return (context) => {
    const linted = projectOf(context.physicalFilename)?.name;
    const root = workspaceRootOf(dirname(context.physicalFilename));
    return (
      linted === undefined ||
      root === undefined ||
      !workspaceDependencies(root, name).has(linted)
    );
  };
}
