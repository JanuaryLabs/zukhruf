import { type Tree, readJson } from '@nx/devkit';

import { appDirectory, projectNameOf } from '../../generators/app-directory.ts';
import { replaceComposeValue } from '../../generators/compose.ts';
import {
  localImage,
  pulledPart,
  variablePrefix,
} from '../../generators/node-app/image/compose-service.ts';
import { imageTagFor } from '../../generators/node-app/project/package-json.ts';
import {
  appImagesBefore,
  pulledMigrateBefore,
} from '../update-0-8-846/written-before-production.ts';
import {
  type ProjectManifest,
  nodeAppRoots,
  projectRootsWith,
} from '../workspace.ts';

/**
 * #11673, ADR 0043: the image that a laptop builds has the name of the Compose
 * project in it, so two workspaces of one scope no longer build one tag. An
 * image that a person named stays. No formatFiles: the rest of compose.yml keeps
 * the layout that a person gave it.
 */
export default function nameLocalImagesByStack(tree: Tree): void {
  for (const root of nodeAppRoots(tree)) {
    const { name } = appDirectory(root);
    const variable = variablePrefix(name);
    const now = appImagesBefore(variable, localImage(name));
    appImagesBefore(variable, imageTagFor(projectNameOf(tree, root))).forEach(
      (before, index) => rename(tree, name, before, String(now[index])),
    );
  }
  for (const root of projectRootsWith(tree, 'prisma.config.ts')) {
    const { name = '' } = readJson<ProjectManifest>(
      tree,
      `${root}/package.json`,
    );
    rename(
      tree,
      'migrate',
      pulledMigrateBefore(imageTagFor(name)).image,
      `\${MIGRATE_IMAGE:-${localImage('migrate')}}`,
    );
  }
}

/** Gives the service, and its part for a pulled image, the new name. */
function rename(
  tree: Tree,
  service: string,
  before: string,
  after: string,
): void {
  for (const part of [service, pulledPart(service)])
    replaceComposeValue(tree, [part, 'image'], before, after);
}
