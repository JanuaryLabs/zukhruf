import {
  type Tree,
  formatFiles,
  joinPathFragments,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import { addMissingKeys } from '../../generators/add-keys.ts';
import type { ProjectPackageJson } from '../../generators/node-app/project/package-json.ts';
import { healthcheckLines } from '../../generators/node-app/server-build/build-stages.ts';
import { zukhrufVersion } from '../../generators/versions.ts';
import { healthcheckBefore } from '../update-0-8-853/written-before-base.ts';
import {
  nodeAppRoots,
  raiseDeclaredPins,
  sourceFiles,
  updateJsonIfChanged,
} from '../workspace.ts';
import { goneRouteLines } from './gone-route.ts';
import { moveServer, terminusPackage } from './move-server.ts';
import { UnprovenServer } from './server-source.ts';

const name = 'stop-backends-with-shutdown';

const added = { '@zukhruf/shutdown': zukhrufVersion };
const terminusImport =
  /\b(?:from|import|require)[\s(]*['"]@godaddy\/terminus['"]/;

/** The comment that node-app wrote above the check of the Dockerfile, which a person can have changed, and the check. */
const splitCheck = (lines: string) => {
  const at = lines.indexOf('HEALTHCHECK');
  return { comment: lines.slice(0, at), check: lines.slice(at) };
};
const oldCheck = splitCheck(healthcheckBefore);
const newCheck = splitCheck(healthcheckLines);
const stopBefore = 'assert.equal(await server.stop(), 0);';

/**
 * #11692, ADR 0045: a backend stops through Shutdown, and terminus leaves, with
 * the /healthz that it answered. A src/server.ts whose whole shape is not known
 * stays with its backend, named in a next step (ADR 0017 decision 5).
 */
export default async function stopBackendsWithShutdown(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const importers = sourceFiles(tree).filter((path) =>
    terminusImport.test(tree.read(path, 'utf-8') ?? ''),
  );
  const steps: string[] = [];
  const moved: string[] = [];
  const left: string[] = [];
  const servers = new Set<string>();
  for (const root of nodeAppRoots(tree)) {
    const path = serverPath(root);
    if (!importers.includes(path)) continue;
    servers.add(path);
    const { isMoved, steps: own } = moveBackend(tree, root, importers);
    (isMoved ? moved : left).push(root);
    steps.push(...own);
  }
  steps.push(
    ...importers
      .filter((path) => !servers.has(path))
      .map(
        (path) =>
          `${path}:${terminusLine(tree, path)} imports ${terminusPackage}, and it is not the src/server.ts of a backend that node-app wrote, so it stays. ${byHand}`,
      ),
    ...(moved.length === 0 ? [] : goneRouteSteps(tree, moved, left)),
  );
  await formatFiles(tree);
  return { nextSteps: steps.map((step) => `${name}: ${step}`) };
}

const byHand =
  'By hand: stop it through Shutdown of @zukhruf/shutdown, as node-app writes src/server.ts now, and give its health check /api/healthz';

const serverPath = (root: string): string =>
  joinPathFragments(root, 'src/server.ts');

function terminusLine(tree: Tree, path: string): number {
  const text = tree.read(path, 'utf-8') ?? '';
  return text.slice(0, text.search(terminusImport)).split('\n').length;
}

function moveBackend(
  tree: Tree,
  root: string,
  importers: readonly string[],
): { isMoved: boolean; steps: string[] } {
  const path = serverPath(root);
  if (!tree.exists(joinPathFragments(root, 'src/routes/healthz.route.ts')))
    return {
      isMoved: false,
      steps: [
        `${path}:${terminusLine(tree, path)} imports ${terminusPackage}, and ${root} has no src/routes/healthz.route.ts to answer /api/healthz in place of the /healthz of terminus, so it stays. ${byHand}`,
      ],
    };
  try {
    const { text, notes } = moveServer(path, tree.read(path, 'utf-8') ?? '');
    tree.write(path, text);
    moveHealthcheck(tree, root);
    moveStopTest(tree, root);
    return {
      isMoved: true,
      steps: [
        [
          `${path} stops through Shutdown: a stop by SIGTERM exits 143 in a container, not 0, and a crash logs server.crashed and exits 1.`,
          ...notes,
        ].join(' '),
        ...moveManifest(tree, root, importers),
      ],
    };
  } catch (error) {
    if (!(error instanceof UnprovenServer)) throw error;
    return {
      isMoved: false,
      steps: [`${path}:${error.line} ${error.message}, so it stays. ${byHand}`],
    };
  }
}

function moveManifest(
  tree: Tree,
  root: string,
  importers: readonly string[],
): string[] {
  const path = joinPathFragments(root, 'package.json');
  const isUsed = importers.some(
    (importer) =>
      importer.startsWith(`${root}/`) && importer !== serverPath(root),
  );
  raiseDeclaredPins(tree, path, added);
  const manifest = readJson<ProjectPackageJson>(tree, path);
  updateJsonIfChanged(tree, path, manifest, (own) => {
    own.dependencies = addMissingKeys(own.dependencies, added);
    if (!isUsed) delete own.dependencies['@godaddy/terminus'];
  });
  return [
    `${path} gets @zukhruf/shutdown${isUsed ? '' : ` in place of ${terminusPackage}`}. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`,
  ];
}

/** Moves the lines of node-app; a check in another form that reads /healthz is a next step of `goneRouteSteps`. */
function moveHealthcheck(tree: Tree, root: string): void {
  const path = joinPathFragments(root, 'Dockerfile');
  const before = tree.read(path, 'utf-8');
  if (before?.includes(oldCheck.check) !== true) return;
  tree.write(
    path,
    before
      .replaceAll(oldCheck.comment, () => newCheck.comment)
      .replaceAll(oldCheck.check, () => newCheck.check),
  );
}

/** The test of the stop that node-app has written since 0.8.847 expects the exit code of the container. */
function moveStopTest(tree: Tree, root: string): void {
  const path = joinPathFragments(root, 'src/app.test.ts');
  const before = tree.read(path, 'utf-8');
  if (before?.includes(stopBefore) !== true) return;
  tree.write(
    path,
    before
      .replaceAll(stopBefore, 'assert.equal(await server.stop(), 143);')
      .replace('ends with exit code 0 when', 'ends with exit code 143 when'),
  );
}

/** Names each file that reads the route of terminus. The files of a backend that stays still have it, and a document reads no route. */
function goneRouteSteps(tree: Tree, moved: string[], left: string[]): string[] {
  const steps: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (path.endsWith('.md')) return;
    // The file of `nx migrate` at the root holds the description of this migration, which names the route.
    if (path === 'migrations.json') return;
    if (left.some((root) => path.startsWith(`${root}/`))) return;
    const [line, ...others] = goneRouteLines(
      path,
      tree.read(path, 'utf-8') ?? '',
    );
    if (line === undefined) return;
    const more =
      others.length === 0 ? '' : ` (and again at ${others.join(', ')})`;
    steps.push(
      `${path}:${line}${more} names /healthz, which ${moved.join(' and ')} no longer ${moved.length === 1 ? 'answers' : 'answer'}. Read /api/healthz there`,
    );
  });
  return steps.toSorted();
}
