import { dirname, join, resolve } from 'node:path';

import { isRecord } from '../unknown-values.ts';
import { readJson } from './project-manifest.ts';

export interface Package {
  /** Absolute folder that holds the package.json. */
  readonly root: string;
  /** The package.json `name`. */
  readonly name: string;
  /** The names in its `dependencies` and `devDependencies`. */
  readonly dependencies: readonly string[];
}

// Rules run once per linted file; most files of a run share a few folders.
const packageByDirectory = new Map<string, Package | undefined>();

function declaredDependencies(manifest: Record<string, unknown>): string[] {
  return ['dependencies', 'devDependencies'].flatMap((field) => {
    const packages = manifest[field];
    return isRecord(packages) ? Object.keys(packages) : [];
  });
}

function findPackage(directory: string): Package | undefined {
  const manifest = readJson(join(directory, 'package.json'));
  if (isRecord(manifest) && typeof manifest['name'] === 'string') {
    return {
      root: directory,
      name: manifest['name'],
      dependencies: declaredDependencies(manifest),
    };
  }
  const parent = dirname(directory);
  return parent === directory ? undefined : packageInDirectory(parent);
}

function packageInDirectory(directory: string): Package | undefined {
  if (!packageByDirectory.has(directory)) {
    packageByDirectory.set(directory, findPackage(directory));
  }
  return packageByDirectory.get(directory);
}

/**
 * The npm package that holds `filename`: the nearest folder at or above it
 * whose package.json has a `name`. A package.json with no name, such as a
 * `{ "type": "module" }` in a subfolder, names no package and is passed over.
 */
export function nearestPackage(filename: string): Package | undefined {
  return packageInDirectory(dirname(resolve(filename)));
}
