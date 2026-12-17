import { readdirSync, realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isTestFile } from '../authoring/path-scope.ts';
import { subpathTargets } from '../manifest/package-exports.ts';
import { isRecord } from '../unknown-values.ts';
import { projectOf } from '../workspace/project-manifest.ts';
import { readJsonc, readText } from '../workspace/root-files.ts';
import { workspaceRootOf } from '../workspace/workspace-root.ts';

// @zukhruf/eslint cannot import @zukhruf/nx, which depends on it, so the rule
// reads the defaults of the test plugin from the `./test.json` of the
// @zukhruf/nx that nx.json names, as Nx loads that plugin from it.
const TEST_PLUGIN = {
  name: '@zukhruf/nx',
  subpath: './test',
  defaults: './test.json',
} as const;

/** The test target that the test plugin gives each project of a workspace. */
interface TestTarget {
  /** The `--test-timeout` of the target. */
  timeout: number;
  /** The files that the target runs. */
  testFile: RegExp;
  /** The config files of a project that the plugin gives no target. */
  vitestConfigs: RegExp[];
}

/**
 * The manifest of the @zukhruf/nx whose test plugin an entry of nx.json's
 * `plugins` names; none for another plugin. Nx loads a package specifier by
 * name and a path from the workspace root (nx 24.1 `getPluginPathAndName`),
 * so the plugin is `@zukhruf/nx/test` or a path to the file that the package
 * exports as `./test`, as zukhruf names its own source.
 */
function testPluginManifest(
  specifier: string,
  root: string,
): string | undefined {
  if (specifier === `${TEST_PLUGIN.name}/test`) {
    try {
      return findPackageJSON(
        TEST_PLUGIN.name,
        pathToFileURL(join(root, 'package.json')),
      );
    } catch (error) {
      if (isRecord(error) && error['code'] === 'ERR_MODULE_NOT_FOUND') {
        throw new Error(
          `no-short-test-timeout: ${join(root, 'nx.json')} names ${specifier}, but ${TEST_PLUGIN.name} cannot be resolved from ${root}. Install ${TEST_PLUGIN.name} in the workspace root.`,
          { cause: error },
        );
      }
      throw error;
    }
  }
  if (!specifier.startsWith('.') && !isAbsolute(specifier)) return undefined;
  let file: string;
  let manifestPath: string | undefined;
  try {
    file = realpathSync(resolve(root, specifier));
    manifestPath = findPackageJSON(pathToFileURL(file));
  } catch (error) {
    // Nx fails to load a plugin file that does not exist.
    if (isRecord(error) && error['code'] === 'ENOENT') return undefined;
    throw error;
  }
  if (manifestPath === undefined) return undefined;
  const manifest = readJsonc(manifestPath);
  if (!isRecord(manifest) || manifest['name'] !== TEST_PLUGIN.name) {
    return undefined;
  }
  const isPlugin = subpathTargets(
    manifest,
    'exports',
    TEST_PLUGIN.subpath,
  ).some((target) => resolve(dirname(manifestPath), target) === file);
  return isPlugin ? manifestPath : undefined;
}

/** The `./test.json` that the @zukhruf/nx of `manifestPath` exports. */
function pluginDefaults(manifestPath: string): {
  timeout: number;
  testFile: string;
  viteConfig: string;
  vitestConfig: string;
} {
  const [target] = subpathTargets(
    readJsonc(manifestPath),
    'exports',
    TEST_PLUGIN.defaults,
  );
  const path =
    target === undefined ? undefined : resolve(dirname(manifestPath), target);
  const defaults = path === undefined ? undefined : readJsonc(path);
  if (
    !isRecord(defaults) ||
    typeof defaults['timeout'] !== 'number' ||
    typeof defaults['testFile'] !== 'string' ||
    typeof defaults['viteConfig'] !== 'string' ||
    typeof defaults['vitestConfig'] !== 'string'
  ) {
    throw new TypeError(
      `no-short-test-timeout: the ${TEST_PLUGIN.name} of ${manifestPath} exports no ${TEST_PLUGIN.defaults} with a number timeout and the string patterns testFile, viteConfig and vitestConfig. This @zukhruf/eslint needs an ${TEST_PLUGIN.name} that exports ${TEST_PLUGIN.defaults}: install the ${TEST_PLUGIN.name} of the same release as @zukhruf/eslint.`,
    );
  }
  return {
    timeout: defaults['timeout'],
    testFile: defaults['testFile'],
    viteConfig: defaults['viteConfig'],
    vitestConfig: defaults['vitestConfig'],
  };
}

/** The test target that the test plugin of nx.json at `root` gives; none without the plugin. */
function pluginTarget(root: string): TestTarget | undefined {
  const nxJson = readJsonc(join(root, 'nx.json'));
  const plugins = isRecord(nxJson) ? nxJson['plugins'] : undefined;
  if (!Array.isArray(plugins)) return undefined;
  for (const entry of plugins) {
    const specifier = isRecord(entry) ? entry['plugin'] : entry;
    if (typeof specifier !== 'string') continue;
    const manifestPath = testPluginManifest(specifier, root);
    if (manifestPath === undefined) continue;
    const defaults = pluginDefaults(manifestPath);
    const options = isRecord(entry) ? entry['options'] : undefined;
    const timeout = isRecord(options) ? options['timeout'] : undefined;
    if (timeout !== undefined && typeof timeout !== 'number') {
      throw new TypeError(
        `no-short-test-timeout: the timeout option of ${specifier} in ${join(root, 'nx.json')} must be a number.`,
      );
    }
    return {
      timeout: timeout ?? defaults.timeout,
      testFile: new RegExp(defaults.testFile),
      vitestConfigs: [
        new RegExp(defaults.viteConfig),
        new RegExp(defaults.vitestConfig),
      ],
    };
  }
  return undefined;
}

/**
 * The JSON file at `path`; `undefined` when it is missing or is not JSON, as
 * packages/nx/src/mod/mods.ts reads the files of a mod.
 */
function readModJson(path: string): unknown {
  const text = readText(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * The hooks files that the plugin root `plugin` loads: its `hooks/hooks.json`
 * and each path that the `hooks` field of its `.claude-plugin/plugin.json`
 * names. None when the folder has no JSON manifest.
 */
function loadedHooks(plugin: string): string[] {
  const manifest = readModJson(join(plugin, '.claude-plugin', 'plugin.json'));
  if (manifest === undefined) return [];
  const named = isRecord(manifest) ? manifest['hooks'] : undefined;
  return [
    'hooks/hooks.json',
    ...(typeof named === 'string' ? [named] : []),
    ...(Array.isArray(named)
      ? named.filter((path) => typeof path === 'string')
      : []),
  ].map((path) => join(plugin, path));
}

/**
 * Whether the project at `projectRoot` owns a Claude Code mod, as
 * packages/nx/src/mod/mods.ts decides (docs/copied-code.md): a plugin root at
 * or above the project, up to the workspace root, loads a hooks file with a
 * `modules` array (its `hooks/hooks.json`, or a path that the `hooks` field of
 * its `.claude-plugin/plugin.json` names), no plugin root nearer to that hooks
 * file loads it too, and the project is the nearest project above it.
 */
function ownsMod(projectRoot: string, root: string): boolean {
  for (let plugin = projectRoot; ; plugin = dirname(plugin)) {
    const owned = loadedHooks(plugin).some((hooks) => {
      const content = readModJson(hooks);
      return (
        isRecord(content) &&
        Array.isArray(content['modules']) &&
        projectOf(hooks)?.root === projectRoot &&
        nearestLoader(hooks, plugin) === plugin
      );
    });
    if (owned) return true;
    if (plugin === root || dirname(plugin) === plugin) return false;
  }
}

/**
 * The plugin root nearest above `hooks` that loads it, searched up to
 * `plugin`, which loads it: a hooks file belongs to the nearest plugin root
 * above it, as in packages/nx/src/mod/mods.ts.
 */
function nearestLoader(hooks: string, plugin: string): string {
  for (let folder = dirname(hooks); ; folder = dirname(folder)) {
    if (folder === plugin || dirname(folder) === folder) return plugin;
    if (loadedHooks(folder).includes(hooks)) return folder;
  }
}

/**
 * Whether the plugin gives the project at `projectRoot` a test target, as
 * packages/nx/src/test/plugin.ts decides (docs/copied-code.md): never the
 * workspace root, never a project that owns a Claude Code mod, and never a
 * Vitest project. The plugin calls a project with a `vitest.config.*` a
 * Vitest project, and one whose `vite.config.*` resolves to a config with
 * `test`; Vite resolves that config asynchronously and a rule runs
 * synchronously, so each project with a `vite.config.*` counts as a Vitest
 * project here.
 */
function hasTestTarget(
  projectRoot: string,
  root: string,
  target: TestTarget,
): boolean {
  if (projectRoot === root) return false;
  if (ownsMod(projectRoot, root)) return false;
  return !readdirSync(projectRoot).some((name) =>
    target.vitestConfigs.some((config) => config.test(name)),
  );
}

// Rules run once per linted file; the files of a run share a few roots.
const targetByRoot = new Map<string, TestTarget | undefined>();
const hasTargetByProject = new Map<string, boolean>();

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
  if (!targetByRoot.has(root)) targetByRoot.set(root, pluginTarget(root));
  const target = targetByRoot.get(root);
  if (target === undefined) return undefined;
  if (isTestFile(filename) && !target.testFile.test(filename)) return undefined;
  const project = projectOf(filename);
  if (project === undefined) return undefined;
  if (!hasTargetByProject.has(project.root)) {
    hasTargetByProject.set(
      project.root,
      hasTestTarget(project.root, root, target),
    );
  }
  return hasTargetByProject.get(project.root) === true
    ? target.timeout
    : undefined;
}
