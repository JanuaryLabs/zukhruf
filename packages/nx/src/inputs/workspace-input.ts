import { realpathSync } from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  type TargetConfiguration,
  normalizePath,
  readJsonFile,
} from '@nx/devkit';

/**
 * Where a file stands for the inputs of a target. Nx hashes a file of the
 * workspace's own source by its path, keys a package under `node_modules` by
 * its lockfile node, and hashes no file outside the workspace (#7054).
 */
export type WorkspaceInput =
  | { readonly kind: 'source'; readonly input: string }
  | { readonly kind: 'installed' }
  | { readonly kind: 'outside' };

export type Inputs = NonNullable<TargetConfiguration['inputs']>;

/**
 * Tells a file of the workspace's own source, with its `{workspaceRoot}/…`
 * input, from a file under `node_modules` and from a file outside the
 * workspace. `path` is a real path, as Node gives a resolved module.
 */
export function workspaceInput(
  workspaceRoot: string,
  path: string,
): WorkspaceInput {
  const file = relative(realpathSync(workspaceRoot), path);
  if (file.split(sep).includes('node_modules')) {
    return { kind: 'installed' };
  }
  const way = normalizePath(file);
  if (leavesBase(way) || isAbsolute(file)) {
    return { kind: 'outside' };
  }
  return { kind: 'source', input: `{workspaceRoot}/${way}` };
}

/**
 * Whether `way`, a normalized relative path with `/` separators, leads out of
 * the folder that it starts from. A name such as `..cache` stays inside
 * (#10282).
 */
export function leavesBase(way: string): boolean {
  return way.split('/')[0] === '..';
}

/**
 * The inputs of a target that runs the package `name`, as Node finds it from
 * the file `from`. An installed package is its name: its lockfile node has an
 * edge to each of its `peerDependencies`, `dependencies` and
 * `optionalDependencies` (`nx/dist/src/plugins/js/lock-file/npm-parser.js:
 * 216-241`, Nx 24.1.1), and Nx hashes the packages that the edges reach, so
 * the name covers them. A package of the workspace has no node (`"link":
 * true`): its manifest maps the `@zukhruf/source` condition to its `src`
 * folder, so the manifest and those files less the tests are the input, and
 * the same three lists of its manifest are walked in turn. A name that no
 * folder holds stays a name, and Nx stops with its own message.
 */
export function packageInputs(
  workspaceRoot: string,
  name: string,
  from: string,
): Inputs {
  return dependencyInputs(workspaceRoot, [name], from, new Set());
}

/**
 * The inputs of a target that runs `files`, files of one package that import
 * what the package depends on. Installed, the package's name keys them, as
 * for {@link packageInputs}. As the workspace's own source, each file is an
 * input, and so is each package that the package's manifest lists. Outside
 * the workspace there is no input: Nx hashes no file there and has no
 * lockfile node for it (#7054).
 */
export function scriptInputs(
  workspaceRoot: string,
  files: readonly [string, ...string[]],
): Inputs {
  const [script] = files;
  const found = findPackageJSON(pathToFileURL(script));
  if (found === undefined) {
    throw new Error(`No package.json holds ${script}.`);
  }
  const manifest = realpathSync(found);
  const place = workspaceInput(workspaceRoot, script);
  if (place.kind === 'outside') {
    return [];
  }
  if (place.kind === 'installed') {
    return [{ externalDependencies: [readManifest(manifest).name] }];
  }
  const own = workspaceInput(workspaceRoot, dirname(manifest));
  return [
    ...files.flatMap((file) => {
      const located = workspaceInput(workspaceRoot, file);
      return located.kind === 'source' ? [located.input] : [];
    }),
    ...dependencyInputs(
      workspaceRoot,
      runtimeNames(readManifest(manifest)),
      manifest,
      new Set(own.kind === 'source' ? [own.input] : []),
    ),
  ];
}

interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function readManifest(path: string): Manifest {
  return readJsonFile<Manifest>(path);
}

// The names that a package's code loads: its own dependencies, and the peers
// that it imports and the host installs. The inputs key on what the manifest
// declares, not on what one script of the package imports.
function runtimeNames({
  dependencies = {},
  peerDependencies = {},
  optionalDependencies = {},
}: Manifest) {
  return [
    ...Object.keys(dependencies),
    ...Object.keys(peerDependencies),
    ...Object.keys(optionalDependencies),
  ];
}

// A pattern that leaves files out applies wherever it stands in the list:
// with the test patterns first, `nx show target inputs chaos:lint` left out
// the test files of `packages/eslint/src` (Nx 24.1.1, 2026-12-19).
function dependencyInputs(
  workspaceRoot: string,
  names: readonly string[],
  from: string,
  skip: ReadonlySet<string>,
): Inputs {
  const seen = new Set(skip);
  const walked: string[] = [];
  const external = new Set<string>();
  const walk = (name: string, manifest: string) => {
    const folder = packageFolder(name, manifest);
    if (folder === undefined) {
      external.add(name);
      return;
    }
    const place = workspaceInput(workspaceRoot, folder);
    if (place.kind === 'outside') {
      throw new Error(
        `${name}, a package that ${manifest} loads, resolves to ${folder}, outside the workspace and outside node_modules, for example through npm link. Nx has no lockfile node for such a package, so @zukhruf/nx cannot hash it. Install ${name} from the registry.`,
      );
    }
    if (place.kind === 'installed') {
      external.add(name);
      return;
    }
    if (seen.has(place.input)) {
      return;
    }
    seen.add(place.input);
    walked.push(place.input);
    const own = join(folder, 'package.json');
    for (const dependency of runtimeNames(readManifest(own))) {
      walk(dependency, own);
    }
  };
  for (const name of names) {
    walk(name, from);
  }
  return [
    ...walked.map((source) => `${source}/package.json`),
    ...walked.map((source) => `!${source}/src/**/*.test.{ts,mts,cts,js,mjs}`),
    ...walked.map((source) => `${source}/src/**/*`),
    ...(external.size > 0 ? [{ externalDependencies: [...external] }] : []),
  ];
}

// The real folder of a package, found in the folders that Node's lookup
// walks from `from`, or nothing when no folder holds it. Resolving
// `<name>/package.json` fails for a package whose exports leave that path
// out (ts-api-utils).
function packageFolder(name: string, from: string) {
  for (const folder of createRequire(from).resolve.paths(name) ?? []) {
    try {
      return realpathSync(join(folder, name));
    } catch (error) {
      if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
  }
  return undefined;
}
