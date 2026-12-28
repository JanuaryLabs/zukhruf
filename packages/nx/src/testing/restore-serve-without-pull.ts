import { type Tree, updateJson } from '@nx/devkit';

import {
  pullFirst,
  pullTargetName,
} from '../generators/node-app/project/package-json.ts';
import { noSyntaxLine } from '../generators/node-app/server-build/build-stages.ts';
import { appSyntaxLine } from '../migrations/pull-base-image-in-serve/pull-base-image-in-serve.ts';
import { replaceIn } from './replace-in.ts';

interface Manifest {
  nx: { targets: Record<string, { dependsOn?: string[] }> };
}

/**
 * Brings the Dockerfile and the targets that today's node-app wrote in
 * `apps/backend` back to those of 0.8.858: the Dockerfile named its frontend,
 * and no target pulled the base image before serve.
 */
export function restoreServeWithoutPull(tree: Tree): void {
  replaceIn(tree, 'Dockerfile', [[noSyntaxLine, appSyntaxLine]]);
  updateJson(tree, 'apps/backend/package.json', (manifest: Manifest) => {
    const { targets } = manifest.nx;
    Reflect.deleteProperty(targets, pullTargetName);
    for (const target of [targets['serve'], targets['portless']]) {
      if (target?.dependsOn === undefined) continue;
      const others = target.dependsOn.filter(
        (entry) => !pullFirst().includes(entry),
      );
      if (others.length > 0) target.dependsOn = others;
      else delete target.dependsOn;
    }
    return manifest;
  });
}
