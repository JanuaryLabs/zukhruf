import { type Tree, readJson, updateJson } from '@nx/devkit';

import { addMissingKeys } from './add-keys.ts';
import {
  type RootPackageJson,
  pinNxFamily,
  sortKeys,
} from './init/root-package-json.ts';

/** The names in the root `dependencies` and `devDependencies`, before an Nx generator runs. */
export function rootDependencyNames(tree: Tree): Set<string> {
  const { dependencies, devDependencies } = readJson<RootPackageJson>(
    tree,
    'package.json',
  );
  return new Set([
    ...Object.keys(dependencies ?? {}),
    ...Object.keys(devDependencies ?? {}),
  ]);
}

/**
 * The install-script decision for fsevents, which vite brings to react-app and
 * ui-package and @nx/jest brings to node-app. It ships prebuilt for macOS, so
 * its script does not run, and strict-allow-scripts stops an install that has
 * no decision for it.
 */
export const fseventsScript = { fsevents: false };

/**
 * @zukhruf/docker, which the tests of an app and of a db package use, brings
 * ssh2. Its native crypto binding and cpu-features are optional: ssh2 falls
 * back to JavaScript.
 */
export const ssh2Scripts = { ssh2: false, 'cpu-features': false };

export interface RootDependencies {
  /** The packages of the app. A package that was there before keeps its version. */
  devDependencies: Record<string, string>;
  /** Packages that the Nx generator adds and no project loads. They go when the run added them. */
  residue?: readonly string[];
  /** The install scripts of the packages that the generator adds. A decision that is there stays. */
  allowScripts?: Record<string, boolean>;
  /** Edges of `overrides`. An edge that is there stays. */
  overrides?: Record<string, unknown>;
}

/**
 * Settles the root package.json after an Nx generator ran: each package of
 * `devDependencies` that was not there before gets its version, also over the
 * version that the Nx generator wrote; each name of `residue` that the run
 * added goes; and `nx` and each `@nx/*` get `nxVersion` (#4532).
 */
export function settleRootDependencies(
  tree: Tree,
  before: Set<string>,
  settings: RootDependencies,
): void {
  updateJson(tree, 'package.json', (packageJson: RootPackageJson) => {
    const dependencies = { ...packageJson.dependencies };
    const devDependencies = { ...packageJson.devDependencies };
    for (const [name, version] of Object.entries(settings.devDependencies)) {
      if (before.has(name)) continue;
      if (name in dependencies) {
        dependencies[name] = version;
      } else {
        devDependencies[name] = version;
      }
    }
    for (const name of settings.residue ?? []) {
      if (before.has(name)) continue;
      Reflect.deleteProperty(dependencies, name);
      Reflect.deleteProperty(devDependencies, name);
    }
    pinNxFamily(dependencies);
    pinNxFamily(devDependencies);
    if (Object.keys(dependencies).length > 0) {
      packageJson.dependencies = sortKeys(dependencies);
    } else {
      delete packageJson.dependencies;
    }
    packageJson.devDependencies = sortKeys(devDependencies);
    if (settings.allowScripts) {
      packageJson.allowScripts = addMissingKeys(
        packageJson.allowScripts,
        settings.allowScripts,
      );
    }
    if (settings.overrides) {
      packageJson.overrides = addMissingKeys(
        packageJson.overrides,
        settings.overrides,
      );
    }
    return packageJson;
  });
}
