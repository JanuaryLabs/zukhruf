import { type Tree, formatFiles, joinPathFragments } from '@nx/devkit';

import { appPackageVersions } from '../../generators/versions.ts';
import { nodeAppRoots, raiseDeclaredPins } from '../workspace.ts';

const name = 'move-backends-to-newest-hono-and-evlog';

/**
 * #9833: node-app writes hono 5.0.6, evlog 2.41.0 and @hono/node-server 2.2.0.
 * It pins evlog and @hono/node-server in the backend alone, and
 * move-peers-in-project-manifests moves only a package that the root
 * package.json declares. So in each backend node-app wrote, each of the three
 * below node-app's pin moves to it, in its section and never down.
 */
export default async function moveBackendsToNewestHonoAndEvlog(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const moves = nodeAppRoots(tree).flatMap((root) =>
    raiseDeclaredPins(tree, joinPathFragments(root, 'package.json'), {
      '@hono/node-server': appPackageVersions['@hono/node-server'],
      evlog: appPackageVersions.evlog,
      hono: appPackageVersions.hono,
    }),
  );
  await formatFiles(tree);
  return {
    nextSteps:
      moves.length > 0
        ? [
            ...moves.map((move) => `${name}: ${move}`),
            `${name}: run npm install; nx migrate reinstalls only when the root package.json changes (#5689)`,
          ]
        : [],
  };
}
