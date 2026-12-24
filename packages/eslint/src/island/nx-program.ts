import { globSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import * as ts from 'typescript';

import { isRecord } from '../unknown-values.ts';
import { projectOf, readJson } from '../workspace/project-manifest.ts';

/**
 * The collection files a package.json registers with Nx, read as nx 24.1
 * reads them: `generators` or `schematics` (`readGeneratorsJson` of
 * `command-line/generate/generator-utils.js`), `executors` or `builders`
 * (`readExecutorJson` of `command-line/run/executor-utils.js`), and the
 * migrations of `readNxMigrateConfig` (`utils/package-json.js`), where
 * `ng-update`, then `nx-migrations`, then the manifest's own `migrations` win
 * in turn, each a path or an object with a `migrations` path.
 */
function collectionPaths(manifest: Record<string, unknown>): string[] {
  const migrations = [
    manifest['ng-update'],
    manifest['nx-migrations'],
    manifest,
  ]
    .map((field) => (isRecord(field) ? field['migrations'] : field))
    .findLast((path) => typeof path === 'string');
  return [
    manifest['generators'] ?? manifest['schematics'],
    manifest['executors'] ?? manifest['builders'],
    migrations,
  ].filter((path) => typeof path === 'string');
}

/**
 * The parsed collection file, or `undefined` when the path names a folder, such
 * as a database package's `migrations` folder of SQL files. Nx registers no
 * migrations for a folder it cannot resolve to a file
 * (`readPackageMigrationConfig` of nx 24.1
 * `command-line/migrate/execute-migration.js`), but throws for such a
 * `generators` or `executors` folder when it runs one.
 */
function readCollection(path: string): unknown {
  try {
    return readJson(path);
  } catch (error) {
    if (isRecord(error) && error['code'] === 'EISDIR') return undefined;
    throw error;
  }
}

const COLLECTION_KEYS = ['generators', 'schematics', 'executors', 'builders'];

/**
 * The module paths an Nx collection names, as absolute paths. Nx takes an
 * entry's `implementation`, or its `factory`, drops the `#export` part and
 * loads the path as it is or with `.js` or `.ts` added (`resolveImplementation`
 * of nx 24.1 `config/schema-utils.js`). An executor entry that is a string
 * names another package's executor.
 */
function implementationPaths(collectionPath: string): string[] {
  const collection = readCollection(collectionPath);
  if (!isRecord(collection)) return [];
  return COLLECTION_KEYS.flatMap((key) => {
    const entries = collection[key];
    return isRecord(entries) ? Object.values(entries) : [];
  }).flatMap((entry) => {
    const path = isRecord(entry)
      ? [entry['implementation'], entry['factory']].find(Boolean)
      : undefined;
    if (typeof path !== 'string') return [];
    const module = resolve(dirname(collectionPath), path.replace(/#.*$/, ''));
    return ['', '.js', '.ts'].map((extension) => module + extension);
  });
}

const configHost: ts.ParseConfigFileHost = {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(diagnostic) {
    throw new Error(
      ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    );
  },
};

/** The project's tsconfig files, parsed as tsc reads them. */
function projectConfigs(root: string): ts.ParsedCommandLine[] {
  return globSync('tsconfig*.json', { cwd: root }).flatMap((file) => {
    const config = ts.getParsedCommandLineOfConfigFile(
      join(root, file),
      undefined,
      configHost,
    );
    return config === undefined ? [] : [config];
  });
}

interface NxPlugin {
  /** Absolute paths that Nx loads as a generator, executor or migration. */
  readonly implementations: ReadonlySet<string>;
  readonly configs: readonly ts.ParsedCommandLine[];
}

// Rules run once per linted file; the files of a project share one manifest.
const pluginByRoot = new Map<string, NxPlugin | undefined>();

function readPlugin(root: string): NxPlugin | undefined {
  const manifest = readJson(join(root, 'package.json'));
  if (!isRecord(manifest)) return undefined;
  const implementations = collectionPaths(manifest).flatMap((path) =>
    implementationPaths(resolve(root, path)),
  );
  if (implementations.length === 0) return undefined;
  return {
    implementations: new Set(implementations),
    configs: projectConfigs(root),
  };
}

function nxPluginAt(root: string): NxPlugin | undefined {
  if (!pluginByRoot.has(root)) pluginByRoot.set(root, readPlugin(root));
  return pluginByRoot.get(root);
}

const ignoreCase = !ts.sys.useCaseSensitiveFileNames;

/**
 * Whether Nx loads `filename` as a generator, executor or migration of its
 * package: the Nx CLI runs that module as part of its own program, in the
 * person's shell, and passes it no environment. A manifest names the build
 * output, so the file counts when a tsconfig of its project emits it to a path
 * the manifest names, or when the manifest names the file itself.
 */
export function inNxProgram(filename: string): boolean {
  const project = projectOf(filename);
  const plugin = project && nxPluginAt(project.root);
  if (plugin === undefined) return false;
  const file = resolve(filename);
  const outputs = plugin.configs
    .filter((config) => config.fileNames.some((name) => resolve(name) === file))
    .flatMap((config) => ts.getOutputFileNames(config, file, ignoreCase));
  return [file, ...outputs].some((path) =>
    plugin.implementations.has(resolve(path)),
  );
}
