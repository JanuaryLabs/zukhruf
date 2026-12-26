import { globSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';

import {
  type ProjectGraph,
  type ProjectGraphProjectNode,
  workspaceRoot,
} from '@nx/devkit';

import { isRecord, stringsAt } from '../unknown-values.ts';
import { reachableProjects } from '../workspace/cached-project-graph.ts';
import { readJson } from '../workspace/project-manifest.ts';
import {
  BUILT_EXTENSIONS,
  buildOptionPaths,
  buildOptions,
  builtScripts,
} from './built-sources.ts';
import { SCRIPT } from './module-imports.ts';
import { npmPublishes } from './npm-publishes.ts';
import { exportTargets, subpathTargets } from './package-exports.ts';

/** Whether the manifest says `private: true`, so npm publishes none of the package. */
export function isPrivate(manifest: unknown): boolean {
  return isRecord(manifest) && manifest['private'] === true;
}

/**
 * The `exports` targets that ship code to the package's consumers. A private
 * package's `./testing` subpath serves only the tests of other packages, so
 * its targets are test support, not shipped code.
 */
function shippedExports(manifest: unknown): string[] {
  if (!isRecord(manifest)) return [];
  const exports = manifest['exports'];
  if (!isPrivate(manifest) || !isRecord(exports)) return exportTargets(exports);
  return Object.entries(exports)
    .filter(([subpath]) => subpath !== './testing')
    .flatMap(([, target]) => exportTargets(target));
}

/** `path`, below `root`, relative to it with `/` separators. */
function pathBelow(root: string, path: string): string {
  return relative(root, path).split(sep).join(posix.sep);
}

/** A declaration file: `SCRIPT` matches its name, but no build writes a script from it. */
const DECLARATION = /\.d\.[cm]?ts$/;

/**
 * A `path` of a manifest up to each of its `testing` segments, because a
 * `testing/` folder can hold another one: `dist/testing` and
 * `dist/testing/pad/testing` in `dist/testing/pad/testing/*.js`.
 */
function upToTesting(path: string): string[] {
  return [...path.matchAll(/(?<=^|\/)testing(?=\/|$)/g)].map(
    ({ index }) => path.slice(0, index) + 'testing',
  );
}

/**
 * The folders that a public `manifest` itself names as the built `testing/`
 * folder at `folder` (relative to the package): each `files` entry without a
 * `!`, and each `exports` target, up to its `testing` segments. A `*` in a
 * target can stand for such a segment, so it becomes the folder's path below
 * the package's source folder: `dist/testing` in `./dist/*.js` for `src/testing`.
 * When the target names the first folders of that path before its `*`, its
 * text does not say whether they are the build's own or the source's, so both
 * places count: `dist/pad/pad/testing` and `dist/pad/testing` in
 * `./dist/pad/*.js` for `src/pad/testing`.
 */
function namedFolders(manifest: unknown, folder: string): string[] {
  const belowSource = folder.replace(/^[^/]+\//, '');
  return [
    ...shippedExports(manifest)
      .map((target) => target.replace(/\*.*/, () => `*${belowSource}/`))
      .flatMap((target) => [target, target.replace(/(?<=\/)(.+\/)\*\1/, '$1')])
      .map((target) => target.replace('*', '')),
    ...stringsAt(manifest, 'files').filter((entry) => !entry.startsWith('!')),
  ].flatMap(upToTesting);
}

/**
 * Whether the package publishes the `testing/` folder at `folder`, relative to
 * `project`'s root. The folder's own modules decide: npm publishes
 * (`published`) one of them at its source path, under a folder that the
 * manifest names, or where a build writes it: the build of a tsconfig at the
 * project's root, or of the `tsConfig` of the first of `buildTargets` that the
 * project has. npm publishes nothing of a private package, but its `exports`
 * ship code to the workspace: a target with a `testing` segment, or with a
 * `*`, which can reach any folder.
 */
function publishes(
  manifest: unknown,
  published: (path: string) => boolean,
  project: ProjectGraphProjectNode,
  folder: string,
  buildTargets: readonly string[],
): boolean {
  if (isPrivate(manifest)) {
    return shippedExports(manifest).some(
      (target) => target.includes('*') || upToTesting(target).length > 0,
    );
  }
  const root = join(workspaceRoot, project.data.root);
  const modules = globSync('**/*', {
    cwd: join(root, folder),
    withFileTypes: true,
  })
    .filter(
      (entry) =>
        entry.isFile() &&
        SCRIPT.test(entry.name) &&
        !DECLARATION.test(entry.name),
    )
    .map((entry) =>
      pathBelow(join(root, folder), join(entry.parentPath, entry.name)),
    );
  const sources = modules.map((module) => posix.join(folder, module));
  const named = namedFolders(manifest, folder).flatMap((at) =>
    modules.flatMap((module) =>
      BUILT_EXTENSIONS.map((extension) =>
        // A `files` entry can start with `/`, and `ignore` throws at such a path.
        posix.join('.', at, module.replace(SCRIPT, extension)),
      ),
    ),
  );
  if ([...sources, ...named].some((path) => published(path))) return true;
  const scripts = builtScripts(
    project.data.root,
    buildOptionPaths(
      buildOptions(project, buildTargets),
      'tsConfig',
      project.data.root,
    ),
  );
  return sources
    .flatMap((source) => scripts.get(join(root, source)) ?? [])
    .some((script) => published(pathBelow(root, script)));
}

/**
 * The `testing/` folders of `project`, relative to its root. A folder inside
 * another project's root belongs to that project, as its files do in Nx.
 */
function testingFolders(
  graph: ProjectGraph,
  project: ProjectGraphProjectNode,
): string[] {
  const root = join(workspaceRoot, project.data.root);
  const otherRoots = new Set(
    Object.values(graph.nodes)
      .filter(({ name }) => name !== project.name)
      .map(({ data }) => join(workspaceRoot, data.root)),
  );
  return globSync('**/testing', {
    cwd: root,
    withFileTypes: true,
    exclude: (entry) =>
      entry.name === 'node_modules' ||
      otherRoots.has(resolve(root, entry.parentPath, entry.name)),
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => pathBelow(root, join(entry.parentPath, entry.name)));
}

/**
 * The projects whose files Nx's dependency-checks reads for `project`: the
 * project itself and, when it is bundled, every project the graph's edges
 * reach from it, as Nx follows them.
 */
export function checkedProjects(
  graph: ProjectGraph,
  project: ProjectGraphProjectNode,
  bundled: boolean,
): ProjectGraphProjectNode[] {
  if (!bundled) return [project];
  return [...reachableProjects(graph, project, () => true).values()];
}

/**
 * The files that hold test support, as `ignoredFiles` globs. A `testing/`
 * folder is test support unless its package publishes it, because
 * a package can ship a testing subpath for its consumers. A private package
 * ships nothing to npm, so the files its `./testing` export maps to, under
 * every condition, are test support too. The globs are relative to the workspace
 * root, not `{projectRoot}`, because Nx applies one `ignoredFiles` list to
 * every project a bundled app inlines. What the package declares decides, so
 * a build does not change the answer. `buildTargets` are the build targets
 * that Nx's check gets; Nx's own default is `build`.
 */
export function testSupportFiles(
  graph: ProjectGraph,
  project: ProjectGraphProjectNode,
  bundled: boolean,
  buildTargets: readonly string[] = ['build'],
): string[] {
  return checkedProjects(graph, project, bundled).flatMap((node) => {
    const root = join(workspaceRoot, node.data.root);
    const manifest = readJson(join(root, 'package.json'));
    const published = npmPublishes(manifest, root);
    const exported = isPrivate(manifest)
      ? subpathTargets(manifest, 'exports', './testing')
      : [];
    return [
      ...testingFolders(graph, node)
        .filter(
          (folder) =>
            !publishes(manifest, published, node, folder, buildTargets),
        )
        .map((folder) => posix.join(node.data.root, folder, '**')),
      ...exported.map((target) => posix.join(node.data.root, target)),
    ];
  });
}
