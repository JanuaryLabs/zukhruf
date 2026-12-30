import { basename, join } from 'node:path';

import { OWNERS, type Owner } from '../authoring/owner.ts';
import { projectOf } from '../workspace/project-manifest.ts';

/** The name of the workspace that holds the owner `name`: the one of its scope. */
const homeOf = (name: Owner): string =>
  name.startsWith('@testrig/') ? '@testrig/source' : 'zukhruf';

/** A package.json that takes the name of an owner of a rule outside the workspace of that owner. */
export interface TakenName {
  readonly manifest: string;
  readonly name: string;
}

/**
 * Each of `files`, workspace-relative, that is a package.json named like an
 * owner of a rule, in a workspace at `root` that is not the one of the owner:
 * the rule is silent in that package's files (docs/adr/0021, step 3). A name is
 * read as the rules read it.
 */
export function takenNames(
  root: string,
  files: readonly string[],
): TakenName[] {
  const workspace = projectOf(join(root, 'package.json'))?.name;
  return files
    .filter((file) => basename(file) === 'package.json')
    .flatMap((manifest) => {
      const name = projectOf(join(root, manifest))?.name;
      const owner = OWNERS.find((candidate) => candidate === name);
      return owner === undefined || homeOf(owner) === workspace
        ? []
        : [{ manifest, name: owner }];
    });
}
