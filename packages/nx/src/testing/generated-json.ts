import { type Tree, readJson } from '@nx/devkit';

/**
 * The JSON files that the generators write, each with the keys that the tests
 * read. A key that is not optional is one that the file has in each test that
 * reads through it: without it that test ends with a TypeError.
 */

/** A target of a project, or its default in nx.json. */
export interface GeneratedTarget {
  [key: string]: unknown;
  command: string;
  options: { [option: string]: unknown; cwd: string; env: NodeJS.ProcessEnv };
  configurations: { development: Record<string, unknown> };
  syncGenerators: string[];
}

/** The targets whose keys the tests read. A test compares any other one as a whole. */
type ReadTarget =
  | 'build'
  | 'dev'
  | 'docker:build'
  | 'lint'
  | 'portless'
  | 'sdk'
  | 'serve'
  | 'test'
  | 'typecheck';

type Targets = Record<ReadTarget, GeneratedTarget> & Record<string, unknown>;

export interface GeneratedManifest {
  [key: string]: unknown;
  name: string;
  workspaces: string[];
  scripts: Record<string, string>;
  exports: Record<'.', object> & Record<string, unknown>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  overrides: Record<string, unknown>;
  allowScripts: Record<string, boolean>;
  nx: { [key: string]: unknown; targets: Targets };
}

export interface GeneratedNxJson {
  [key: string]: unknown;
  namedInputs: { production: unknown[]; sharedGlobals: unknown[] };
  plugins: (string | { plugin: string; options: Record<string, unknown> })[];
  targetDefaults: Targets;
  sync: { applyChanges: boolean; generatorOptions: Record<string, unknown> };
  generators: Record<
    '@nx/node' | '@nx/react',
    { application: Record<string, unknown> }
  >;
}

export interface GeneratedTsconfig {
  [key: string]: unknown;
  compilerOptions: {
    [option: string]: unknown;
    outDir: string;
    tsBuildInfoFile: string;
    types: string[];
  };
  include: string[];
  references: { path: string }[];
}

export function readManifest(tree: Tree, path: string): GeneratedManifest {
  return readJson<GeneratedManifest>(tree, path);
}

export function readNxJson(tree: Tree): GeneratedNxJson {
  return readJson<GeneratedNxJson>(tree, 'nx.json');
}

export function readTsconfig(tree: Tree, path: string): GeneratedTsconfig {
  return readJson<GeneratedTsconfig>(tree, path);
}

/** Any other JSON file, such as a `project.json` or `.prettierrc`, whose keys a test compares as a whole. */
export function readKeys(tree: Tree, path: string): Record<string, unknown> {
  return readJson<Record<string, unknown>>(tree, path);
}
