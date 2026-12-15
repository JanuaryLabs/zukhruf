import { readdirSync, realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isTestFile } from '../authoring/path-scope.ts';
import { subpathTargets } from '../manifest/package-exports.ts';
import { isRecord } from '../unknown-values.ts';
import { projectOf } from '../workspace/project-manifest.ts';
import { readJsonc } from '../workspace/root-files.ts';
import { workspaceRootOf } from '../workspace/workspace-root.ts';

// The rest of this file is a copy of how @zukhruf/nx/test decides a test
// target and its limit (docs/copied-code.md): @zukhruf/eslint cannot import
// @zukhruf/nx, which depends on it.

const TEST_PLUGIN = { name: '@zukhruf/nx', subpath: './test' } as const;

// packages/nx/src/test/plugin.ts:149
const DEFAULT_TIMEOUT = 300_000;

// packages/nx/src/test/test-file.ts:3
const NODE_TEST_FILE = /\.test\.(?:ts|mts|cts|js|mjs)$/;

// packages/nx/src/test/plugin.ts:23-24
const VITE_CONFIG = /^(?:vite|vitest)\.config\.(?:js|ts|mjs|mts|cjs|cts)$/;

/**
 * Whether an entry of nx.json's `plugins` is the test plugin of @zukhruf/nx.
 * Nx loads a package specifier by name and a path from the workspace root
 * (nx 24.1 `getPluginPathAndName`), so the plugin is `@zukhruf/nx/test` or a
 * path to the file that the package exports as `./test`, as zukhruf names its
 * own source.
 */
function isTestPlugin(specifier: string, root: string): boolean {
  if (specifier === `${TEST_PLUGIN.name}/test`) return true;
  if (!specifier.startsWith('.') && !isAbsolute(specifier)) return false;
  let file: string;
  let manifestPath: string | undefined;
  try {
    file = realpathSync(resolve(root, specifier));
    manifestPath = findPackageJSON(pathToFileURL(file));
  } catch (error) {
    // Nx fails to load a plugin file that does not exist.
    if (isRecord(error) && error['code'] === 'ENOENT') return false;
    throw error;
  }
  if (manifestPath === undefined) return false;
  const manifest = readJsonc(manifestPath);
  if (!isRecord(manifest) || manifest['name'] !== TEST_PLUGIN.name) {
    return false;
  }
  return subpathTargets(manifest, 'exports', TEST_PLUGIN.subpath).some(
    (target) => resolve(dirname(manifestPath), target) === file,
  );
}

/** The `--test-timeout` that the test plugin of nx.json at `root` gives each test target; none without the plugin. */
function pluginTimeout(root: string): number | undefined {
  const nxJson = readJsonc(join(root, 'nx.json'));
  const plugins = isRecord(nxJson) ? nxJson['plugins'] : undefined;
  if (!Array.isArray(plugins)) return undefined;
  for (const entry of plugins) {
    const specifier = isRecord(entry) ? entry['plugin'] : entry;
    if (typeof specifier !== 'string' || !isTestPlugin(specifier, root)) {
      continue;
    }
    const options = isRecord(entry) ? entry['options'] : undefined;
    const timeout = isRecord(options) ? options['timeout'] : undefined;
    if (timeout === undefined) return DEFAULT_TIMEOUT;
    if (typeof timeout !== 'number') {
      throw new TypeError(
        `no-short-test-timeout: the timeout option of ${specifier} in ${join(root, 'nx.json')} must be a number.`,
      );
    }
    return timeout;
  }
  return undefined;
}

/**
 * Whether the plugin gives the project at `projectRoot` a test target, as
 * packages/nx/src/test/plugin.ts:185-194 decides: never the workspace root,
 * and never a Vitest project. The plugin calls a project with a
 * `vitest.config.*` a Vitest project, and one whose `vite.config.*` resolves
 * to a config with `test`; Vite resolves that config asynchronously and a rule
 * runs synchronously, so each project with a `vite.config.*` counts as a
 * Vitest project here.
 */
function hasTestTarget(projectRoot: string, root: string): boolean {
  if (projectRoot === root) return false;
  return !readdirSync(projectRoot).some((name) => VITE_CONFIG.test(name));
}

// Rules run once per linted file; the files of a run share a few roots.
const timeoutByRoot = new Map<string, number | undefined>();
const targetByProject = new Map<string, boolean>();

/**
 * The limit of the @zukhruf/nx/test target that runs `filename`: a
 * `node:test` file of a project the plugin gives a target, or a test helper
 * of such a project. None when the workspace's nx.json has no such plugin, or
 * when the target does not run the file: a `.spec` or `.tsx` test, and each
 * file of a Vitest project, whose limit is Vitest's own.
 */
export function testTargetTimeout(filename: string): number | undefined {
  const root = workspaceRootOf(dirname(resolve(filename)));
  if (root === undefined) return undefined;
  if (!timeoutByRoot.has(root)) timeoutByRoot.set(root, pluginTimeout(root));
  const timeout = timeoutByRoot.get(root);
  if (timeout === undefined) return undefined;
  if (isTestFile(filename) && !NODE_TEST_FILE.test(filename)) return undefined;
  const project = projectOf(filename);
  if (project === undefined) return undefined;
  if (!targetByProject.has(project.root)) {
    targetByProject.set(project.root, hasTestTarget(project.root, root));
  }
  return targetByProject.get(project.root) === true ? timeout : undefined;
}
