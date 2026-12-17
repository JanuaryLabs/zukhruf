import { type Tree, formatFiles, joinPathFragments, logger } from '@nx/devkit';
import { lt, minVersion, validRange } from 'semver';

import { appPackageVersions } from '../../generators/versions.ts';
import { projectRootsWith, updateJsonIfChanged } from '../workspace.ts';

const name = 'move-backends-to-hono-5';

/**
 * The packages of a backend whose types or peers are those of one hono. The
 * root's hono moves through packageJsonUpdates and move-peers-in-project-manifests,
 * but nx migrate writes the root package.json only, and node-app pins evlog
 * and @sdk-it/hono in the backend alone: an @sdk-it/hono before 0.53.14 brings
 * a hono 4 of its own, whose HonoRequest never matches hono 5's (#7272).
 */
const honoPackages = [
  'hono',
  'evlog',
  '@sdk-it/hono',
  '@hono/node-server',
] as const;

/** The route step of evlogRequestContext as node-app wrote it before Hono 5. */
const hono4Import = "import { routePath } from 'hono/route';";
const hono4Step = `    // routePath() with the default index reads the handler that answered; an
    // explicit -1 would pick the last *matched* route (a catch-all).
    const matchedPath = routePath(context);
    if (matchedPath) {
      requestLogger?.set({ route: matchedPath });
    }
`;

/**
 * The import of the route step of evlogRequestContext for Hono 5. node-app
 * wrote it until the backend imported @zukhruf/evlog, whose requestLogging()
 * stamps the route (#6701); move-backends-to-zukhruf-evlog replaces the file.
 */
export const answeringRouteImport =
  "import { matchedRoutes } from 'hono/route';";

/**
 * The step of evlogRequestContext in logging.ts that stamps the route that
 * answered on the wide event, after `await next()`, on Hono 5.
 */
export const answeringRouteStep = `    // Hono 5 restores c.req.routeIndex when next() returns, so routePath()
    // here names this middleware, and routePath(context, -1) the last matched
    // route, such as the UI's catch-all. The route that answered is the first
    // matched one whose handler takes no next, the test hono/route's own
    // example uses to tell a handler from a middleware.
    const answered = matchedRoutes(context).find(
      ({ handler }) => handler.length < 2,
    );
    if (answered) {
      requestLogger?.set({ route: answered.path });
    }
`;

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/**
 * #8159: node-app writes Hono 5. In each backend node-app wrote (a project
 * with sdk-it.config.ts), the hono packages that its package.json declares
 * move to node-app's pins, in their section and never down. Hono 5 restores
 * c.req.routeIndex when next() returns, so the routePath() that node-app
 * wrote after `await next()` in src/logging.ts stamps the route of
 * evlogRequestContext itself on every wide event: a logging.ts with that step
 * as node-app wrote it gets the step node-app writes now, and a logging.ts
 * that calls routePath() in another form stays, each call logged with its
 * file and line (ADR 0017 decision 7).
 */
export default async function moveBackendsToHono5(tree: Tree): Promise<void> {
  for (const root of projectRootsWith(tree, 'sdk-it.config.ts')) {
    movePins(tree, joinPathFragments(root, 'package.json'));
    moveRouteStep(tree, joinPathFragments(root, 'src/logging.ts'));
  }
  await formatFiles(tree);
}

function movePins(tree: Tree, path: string): void {
  const moves: string[] = [];
  updateJsonIfChanged<Manifest>(tree, path, (manifest) => {
    for (const section of ['dependencies', 'devDependencies'] as const) {
      const pins = manifest[section];
      if (pins === undefined) continue;
      for (const dependency of honoPackages) {
        const version = pins[dependency];
        const target = appPackageVersions[dependency];
        // A version or range whose lowest version is at or above node-app's
        // pin stays, as does one that is not semver (a path, an alias).
        if (version === undefined || validRange(version) === null) continue;
        const lowest = minVersion(version);
        if (lowest === null || !lt(lowest, target)) continue;
        pins[dependency] = target;
        moves.push(`${path} ${dependency} ${version} -> ${target}`);
      }
    }
  });
  for (const move of moves) logger.info(`${name}: ${move}`);
}

function moveRouteStep(tree: Tree, path: string): void {
  const source = tree.read(path, 'utf-8');
  if (source === null) return;
  if (source.includes(hono4Import) && source.includes(hono4Step)) {
    tree.write(
      path,
      source
        .replace(hono4Import, answeringRouteImport)
        .replace(hono4Step, answeringRouteStep),
    );
    logger.info(
      `${name}: ${path} stamps the route that answered, not its own, on Hono 5`,
    );
    return;
  }
  for (const [index, line] of source.split('\n').entries()) {
    const code = line.trimStart();
    if (code.startsWith('//') || code.startsWith('*')) continue;
    if (!code.includes('routePath(')) continue;
    logger.info(
      `${name}: ${path}:${index + 1} calls routePath(); after await next(), Hono 5 gives it the route of the middleware that calls it`,
    );
  }
}
