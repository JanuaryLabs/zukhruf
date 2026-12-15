import { relative, sep } from 'node:path';

import type { Rule } from 'eslint';

import { projectOf } from '../workspace/project-manifest.ts';

// The owner of a rule implements what the rule sends code to: a ban of mssql
// is silent in @zukhruf/sql, which wraps mssql. A package is named by the
// `name` of the package.json of the linted file's project, so the owner is a
// fact of the rule, not an option of a host's config (docs/adr/0021).

/** Whether the linted file lies outside each of `packages`, the owners of a rule. */
export function outsidePackages(
  packages: readonly string[],
): (context: Rule.RuleContext) => boolean {
  return (context) => {
    const name = projectOf(context.physicalFilename)?.name;
    return name === undefined || !packages.includes(name);
  };
}

/**
 * Whether the linted file is other than `module`, a file of the package
 * `name` given relative to the package's folder: the owner of a rule whose
 * remedy is one module, such as the Latch of @zukhruf/async.
 */
export function outsideModule(
  name: string,
  module: string,
): (context: Rule.RuleContext) => boolean {
  return (context) => {
    const project = projectOf(context.physicalFilename);
    if (project?.name !== name) return true;
    const path = relative(project.root, context.physicalFilename);
    return path.split(sep).join('/') !== module;
  };
}
