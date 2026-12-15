import { type Tree, joinPathFragments } from '@nx/devkit';

import { addLines } from '../../generators/add-lines.ts';
import { dockerignore, infraRoot } from '../../generators/dokploy/files.ts';

/**
 * #5965: a repo that dokploy set up, which leaves its compose.dokploy.yml in
 * the infra project, keeps the OpenTofu state, its plaintext backups, tfvars
 * and the saved plan out of the image's build context, as the .dockerignore
 * of dokploy does now.
 */
export default function addOpentofuDockerignore(tree: Tree): void {
  if (!tree.exists(joinPathFragments(infraRoot, 'compose.dokploy.yml'))) {
    return;
  }
  addLines(tree, '.dockerignore', dockerignore);
}
