import { posix } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';

import {
  type NxJsonConfiguration,
  type TargetConfiguration,
  type Tree,
  formatFiles,
  getProjects,
  joinPathFragments,
  readJson,
  visitNotIgnoredFiles,
  writeJson,
} from '@nx/devkit';
import { type SemVer, coerce, lt } from 'semver';

import type { AppDirectory } from '../generators/app-directory.ts';
import { type TargetOptions, pluginName } from '../generators/init/nx-json.ts';
import { isNodeApp } from '../generators/node-app/node-app.ts';

/** The package.json of a generated project: its targets are in its `nx` key. */
export interface ProjectManifest {
  name?: string;
  nx?: { targets?: Record<string, TargetConfiguration<TargetOptions>> };
}

interface Pins {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const pinSections = ['dependencies', 'devDependencies'] as const;

/**
 * Moves each package of `pins` that the package.json at `path` declares up to
 * its pin, in the section that declares it and never down, and gives each move
 * as `<path> <name> <before> -> <after>`. A package the manifest does not
 * declare is not added. A version is read as Nx's addDependenciesToPackageJson
 * reads it, with semver's coerce: an npm alias reads as its version
 * (`npm:typescript@7.0.2` is 7.0.2), but a number in the aliased name comes
 * first (`npm:@typescript/typescript6@6.0.2` is 6.0.0), and a range as its
 * lowest version. A value that names no version, such as `workspace:*` or
 * `file:../lib`, stays. That function adds a package and writes both sections
 * sorted (nx 24.1.1 @nx/devkit package-json.js writeDirectDependencies), so it
 * would give a manifest an empty `devDependencies` and a new key order.
 */
export function raiseDeclaredPins(
  tree: Tree,
  path: string,
  pins: Record<string, string>,
): string[] {
  const moves: string[] = [];
  updateJsonIfChanged(tree, path, readJson<Pins>(tree, path), (manifest) => {
    for (const section of pinSections)
      for (const [name, pin] of Object.entries(pins)) {
        const version = manifest[section]?.[name];
        if (version === undefined) continue;
        const declared = coerce(version, { includePrerelease: true });
        if (declared === null || !lt(declared, pinnedVersion(name, pin)))
          continue;
        manifest[section] = { ...manifest[section], [name]: pin };
        moves.push(`${path} ${name} ${version} -> ${pin}`);
      }
  });
  return moves;
}

function pinnedVersion(name: string, pin: string): SemVer {
  const version = coerce(pin, { includePrerelease: true });
  if (version === null)
    throw new Error(`The pin ${pin} of ${name} names no version`);
  return version;
}

/**
 * Writes a JSON file of the Tree, whose value is `value`, only when `update`
 * changes that value, so a second run writes nothing, and a file whose keys
 * are in another order keeps its text. `update` changes a copy of the value.
 */
export function updateJsonIfChanged<T extends object>(
  tree: Tree,
  path: string,
  value: T,
  update: (value: T) => void,
): void {
  const after = structuredClone(value);
  update(after);
  if (!isDeepStrictEqual(value, after)) writeJson(tree, path, after);
}

/** Each package.json from the folder of `file` up to the root of the repo, the nearest first. */
export function* manifestsAbove(tree: Tree, file: string): Generator<string> {
  let directory = posix.dirname(file);
  for (;;) {
    const path = joinPathFragments(directory, 'package.json');
    if (tree.exists(path)) yield path;
    if (directory === '.') return;
    directory = posix.dirname(directory);
  }
}

/**
 * The root of each project that holds `marker`, the file a generator leaves
 * in the projects of its kind: `prisma.config.ts` for a db package and
 * `sdk-it.config.ts` for a backend with a generated client. A backend can have
 * no client, so `nodeAppRoots` finds the node-apps.
 */
export function projectRootsWith(tree: Tree, marker: string): string[] {
  return manifestRoots(tree).filter((root) =>
    tree.exists(joinPathFragments(root, marker)),
  );
}

/** The root of each backend that node-app wrote, with a generated client or without. */
export function nodeAppRoots(tree: Tree): string[] {
  return manifestRoots(tree).filter((root) => isNodeApp(tree, root));
}

/** The flags of `docker compose` and of its `up` that take a value (Compose 5), so that the value is not read as a service. */
const composeValueFlags = {
  ansi: { type: 'string' },
  'env-file': { type: 'string' },
  file: { type: 'string', short: 'f' },
  parallel: { type: 'string' },
  profile: { type: 'string' },
  progress: { type: 'string' },
  'project-directory': { type: 'string' },
  'project-name': { type: 'string', short: 'p' },
  attach: { type: 'string' },
  'exit-code-from': { type: 'string' },
  'no-attach': { type: 'string' },
  pull: { type: 'string' },
  scale: { type: 'string' },
  timeout: { type: 'string', short: 't' },
  'wait-timeout': { type: 'string' },
} as const;

/** Whether the serve of a backend is a `docker compose up` that names its service, alone or with others. */
export function isServedInStack(
  tree: Tree,
  { projectRoot, name }: Pick<AppDirectory, 'projectRoot' | 'name'>,
): boolean {
  const { nx } = readJson<ProjectManifest>(
    tree,
    joinPathFragments(projectRoot, 'package.json'),
  );
  const { positionals } = parseArgs({
    args: nx?.targets?.['serve']?.command?.split(/\s+/) ?? [],
    options: composeValueFlags,
    strict: false,
  });
  const [docker, compose, subcommand, ...services] = positionals;
  return (
    docker === 'docker' &&
    compose === 'compose' &&
    subcommand === 'up' &&
    services.includes(name)
  );
}

/** Runs `move` on each backend that node-app wrote, formats the files, and gives the next steps of `move` with the name of the migration before each. */
export async function migrateBackends(
  tree: Tree,
  name: string,
  move: (root: string) => string[],
): Promise<{ nextSteps: string[] }> {
  const nextSteps = nodeAppRoots(tree)
    .flatMap((root) => move(root))
    .map((step) => `${name}: ${step}`);
  await formatFiles(tree);
  return { nextSteps };
}

/** Each project root with a package.json: the generators write their targets there. */
function manifestRoots(tree: Tree): string[] {
  return [...getProjects(tree).values()]
    .map((project) => project.root)
    .filter((root) => tree.exists(joinPathFragments(root, 'package.json')))
    .toSorted();
}

/** The name of each package that the workspace holds itself, which npm links at any range that its version fits. */
export function workspacePackageNames(tree: Tree): ReadonlySet<string> {
  return new Set(
    manifestRoots(tree).flatMap((root) => {
      const { name } = readJson<ProjectManifest>(
        tree,
        joinPathFragments(root, 'package.json'),
      );
      return name ?? [];
    }),
  );
}

/** Whether nx.json registers the plugin, for example `@nx/vite/plugin`. */
export function hasPlugin(tree: Tree, plugin: string): boolean {
  if (!tree.exists('nx.json')) return false;
  const { plugins = [] } = readJson<NxJsonConfiguration>(tree, 'nx.json');
  return plugins.some((entry) => pluginName(entry) === plugin);
}

/** The plugins that init writes, all three since its first version (e35fc327). */
const initPlugins = [
  '@zukhruf/nx/lint',
  '@zukhruf/nx/format',
  '@zukhruf/nx/test',
];

/**
 * Whether init wrote the repo's nx.json: it registers the three plugins of
 * init. A migration that brings a change of init to nx.json runs only there.
 */
export function ranInit(tree: Tree): boolean {
  return initPlugins.every((plugin) => hasPlugin(tree, plugin));
}

const SOURCE = /\.[cm]?[jt]sx?$/;

/** Each source file under `directory` that Git does not ignore, `.ts`, `.tsx`, `.js`, `.mjs` and the like. */
export function sourceFiles(tree: Tree, directory = ''): string[] {
  const files: string[] = [];
  visitNotIgnoredFiles(tree, directory, (path) => {
    if (SOURCE.test(path)) files.push(path);
  });
  return files.toSorted();
}

/**
 * The value of `KEY` in an env file: undefined when the file has no line for
 * the key, and `''` for `KEY=`.
 */
export function envValue(content: string, key: string): string | undefined {
  return new RegExp(`^${key}=(.*)$`, 'm').exec(content)?.[1];
}
