import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { isRecord, stringsAt } from '../unknown-values.ts';

export interface Project {
  /** Absolute folder that holds the project's project.json or package.json. */
  readonly root: string;
  /** Tags from project.json `tags` and package.json `nx.tags`. */
  readonly tags: readonly string[];
  /** The package.json `name`, when the folder has a named package.json. */
  readonly name: string | undefined;
}

const projectByDirectory = new Map<string, Project | undefined>();

/** The parsed JSON file at `path`, or `undefined` when there is none. */
export function readJson(path: string): unknown {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
}

function projectAt(directory: string): Project | undefined {
  const projectJson = join(directory, 'project.json');
  const packageJson = join(directory, 'package.json');
  if (!existsSync(projectJson) && !existsSync(packageJson)) return undefined;
  const packageManifest = readJson(packageJson);
  const nx = isRecord(packageManifest) ? packageManifest['nx'] : undefined;
  const name = isRecord(packageManifest) ? packageManifest['name'] : undefined;
  return {
    root: directory,
    name: typeof name === 'string' ? name : undefined,
    tags: [
      ...stringsAt(readJson(projectJson), 'tags'),
      ...stringsAt(nx, 'tags'),
    ],
  };
}

function findProject(directory: string): Project | undefined {
  const project = projectAt(directory);
  if (project) return project;
  const parent = dirname(directory);
  return parent === directory ? undefined : projectOfDirectory(parent);
}

function projectOfDirectory(directory: string): Project | undefined {
  if (!projectByDirectory.has(directory)) {
    projectByDirectory.set(directory, findProject(directory));
  }
  return projectByDirectory.get(directory);
}

/**
 * The project that holds `filename`, as Nx defines one: the nearest folder with
 * a project.json or a package.json. Its tags are read from those manifests
 * rather than from Nx's cached project graph, which does not exist on a fresh
 * clone, so tags that an Nx plugin infers are not seen.
 */
export function projectOf(filename: string): Project | undefined {
  return projectOfDirectory(dirname(resolve(filename)));
}
