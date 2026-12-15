import { basename, join } from 'node:path';

import { OWNERS } from '../authoring/owner.ts';
import { projectOf } from '../workspace/project-manifest.ts';

// The workspace whose packages are the owners.
const REPOSITORY = 'zukhruf';

/** A package.json outside zukhruf that takes the name of an owner of a rule. */
export interface TakenName {
  readonly manifest: string;
  readonly name: string;
}

/**
 * Each of `files`, workspace-relative, that is a package.json named like an
 * owner of a rule, in a workspace at `root` that is not zukhruf: the rule is
 * silent in that package's files (docs/adr/0021, step 3). A name is read as
 * the rules read it.
 */
export function takenNames(
  root: string,
  files: readonly string[],
): TakenName[] {
  if (projectOf(join(root, 'package.json'))?.name === REPOSITORY) return [];
  return files
    .filter((file) => basename(file) === 'package.json')
    .flatMap((manifest) => {
      const name = projectOf(join(root, manifest))?.name;
      const owner = OWNERS.find((candidate) => candidate === name);
      return owner === undefined ? [] : [{ manifest, name: owner }];
    });
}
