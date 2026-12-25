import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { joinPathFragments } from '@nx/devkit';

import { nearestRoot } from '../project-roots.ts';

/**
 * The files that make a mod, for the glob of each area that reads mods: the
 * manifest of each plugin, which says which hooks files it loads. The `hooks`
 * field may name a file of any name, so the hooks files are read by the paths
 * that the manifests give; Nx computes the projects again on each change of
 * a file, so they need no place in the glob.
 */
export const modFiles =
  '.claude-plugin/plugin.json,**/.claude-plugin/plugin.json';

/** A mod and the project that owns it, each path from the workspace root. */
export interface Mod {
  /** The project root. */
  readonly root: string;
  /** The plugin root: the folder that holds `.claude-plugin/plugin.json`. */
  readonly plugin: string;
  /** The hooks file whose `modules` key makes the plugin a mod. */
  readonly hooks: string;
}

/**
 * Each mod that a project owns (ADR 0036). A hooks file with a `modules`
 * array makes its plugin a mod, when the plugin loads it: the plugin's
 * `hooks/hooks.json`, or a path that the `hooks` field of its manifest names.
 * The project that owns the mod is the nearest project root above the hooks
 * file, and it must be the plugin root or a folder inside it. A mod that no
 * such project owns gets no project: any root that a plugin returns becomes
 * one (ADR 0003).
 */
export function mods(
  files: readonly string[],
  roots: ReadonlySet<string>,
  workspaceRoot: string,
): Mod[] {
  const loadedBy = new Map<string, string>();
  for (const manifest of files.filter(
    (file) =>
      basename(file) === 'plugin.json' &&
      basename(dirname(file)) === '.claude-plugin',
  )) {
    const plugin = dirname(dirname(manifest));
    const declared = readJson(workspaceRoot, manifest);
    if (declared === undefined) {
      continue;
    }
    const named: unknown = Reflect.get(Object(declared), 'hooks');
    for (const path of [
      'hooks/hooks.json',
      ...(typeof named === 'string' ? [named] : []),
      ...(Array.isArray(named)
        ? named.filter((path) => typeof path === 'string')
        : []),
    ]) {
      const hooks = joinPathFragments(plugin, path);
      const nearer = loadedBy.get(hooks);
      // A hooks file belongs to the nearest plugin root above it.
      if (nearer === undefined || nearer.length < plugin.length) {
        loadedBy.set(hooks, plugin);
      }
    }
  }
  return [...loadedBy].flatMap(([hooks, plugin]) => {
    if (!hasModules(workspaceRoot, hooks)) {
      return [];
    }
    const root = nearestRoot(roots, dirname(hooks));
    return root === undefined || !inside(root, plugin)
      ? []
      : [{ root, plugin, hooks }];
  });
}

function hasModules(workspaceRoot: string, hooks: string) {
  const content = readJson(workspaceRoot, hooks);
  return Array.isArray(Reflect.get(Object(content), 'modules'));
}

function inside(folder: string, plugin: string) {
  return plugin === '.' || folder === plugin || folder.startsWith(`${plugin}/`);
}

// createNodes runs in every Nx command of the workspace, so a hooks file that
// is missing or is not JSON is no mod instead of failing the graph. Claude
// Code reports it when it loads the plugin.
function readJson(workspaceRoot: string, file: string): unknown {
  try {
    return JSON.parse(readFileSync(join(workspaceRoot, file), 'utf8'));
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (Error.isError(error) && 'code' in error && error.code === 'ENOENT')
    ) {
      return undefined;
    }
    throw error;
  }
}
