import { type Tree, offsetFromRoot, updateJson } from '@nx/devkit';

import { envComment } from '../generators/prisma/files.ts';
import {
  composeDevTargets,
  composeDevYml,
  envCommentBefore,
} from '../migrations/update-0-8-843/written-before-stack-database.ts';
import type { GeneratedManifest } from './generated-json.ts';
import { generatedFile } from './generator-tree.ts';
import { restoreDefaultPorts } from './restore-default-ports.ts';

export interface FormerPackage {
  root: string;
  name: string;
  /** The database of the package. */
  database: string;
}

/**
 * Brings the db packages that today's prisma wrote back to those
 * of 0.8.842, with the Postgres of compose.dev.yml. It removes compose.yml and
 * the root env files: a workspace with a backend gets the ones of then from
 * restoreHostServe, after this.
 */
export function restoreComposeDev(
  tree: Tree,
  ...packages: [FormerPackage, ...FormerPackage[]]
): void {
  restoreDefaultPorts(tree);
  const [first] = packages;
  tree.write(
    'compose.dev.yml',
    composeDevYml({ port: 5432, name: first.database }, first.name),
  );
  for (const { root, database } of packages) {
    updateJson(tree, `${root}/package.json`, (manifest: GeneratedManifest) => {
      Object.assign(
        manifest.nx.targets,
        composeDevTargets(offsetFromRoot(root), { port: 5432, name: database }),
      );
      return manifest;
    });
    for (const file of ['.env.example', '.env']) {
      const path = `${root}/${file}`;
      tree.write(
        path,
        generatedFile(tree, path).replace(envComment, () => envCommentBefore),
      );
    }
  }
  for (const path of ['compose.yml', '.env.example', '.env']) tree.delete(path);
}
