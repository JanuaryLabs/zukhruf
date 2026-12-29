import {
  type ExpandedPluginConfiguration,
  type NxJsonConfiguration,
  type PluginConfiguration,
  type TargetConfiguration,
  type Tree,
  updateJson,
} from '@nx/devkit';

import { documentation } from '../../test/documentation.ts';
import { addMissingKeys } from '../add-keys.ts';

type InputDefinition = NonNullable<
  NxJsonConfiguration['namedInputs']
>[string][number];

// The hash of a task does not read the environment, so NODE_ENV is an input:
// a build under another value is never served from the cache.
export const production: InputDefinition[] = [
  'default',
  '!{projectRoot}/eslint.config.mjs',
  '!{projectRoot}/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)',
  '!{projectRoot}/tsconfig.test.json',
  '!{projectRoot}/tsconfig.spec.json',
  { env: 'NODE_ENV' },
  ...documentation,
];

const namedInputs: Record<string, InputDefinition[]> = {
  default: ['{projectRoot}/**/*', 'sharedGlobals'],
  production,
  sharedGlobals: [
    '{workspaceRoot}/eslint.config.mjs',
    '{workspaceRoot}/tsconfig.base.json',
  ],
};

/** The plugins that init registers. */
const plugins = [
  {
    plugin: '@nx/js/typescript',
    options: {
      typecheck: { targetName: 'typecheck' },
      build: {
        targetName: 'build',
        configName: 'tsconfig.lib.json',
        buildDepsName: 'build-deps',
        watchDepsName: 'watch-deps',
      },
    },
  },
  { plugin: '@nx/eslint/plugin', options: { targetName: 'lint' } },
  '@zukhruf/nx/lint',
  '@zukhruf/nx/format',
  '@zukhruf/nx/test',
  '@zukhruf/nx/api-report',
  '@zukhruf/nx/dataset',
] as const satisfies readonly OrderedPlugin[];

export const pluginName = (entry: PluginConfiguration) =>
  typeof entry === 'string' ? entry : entry.plugin;

/**
 * Where a plugin stands in nx.json. Of two plugins that infer one target, Nx
 * takes the later one, so `@zukhruf/nx/opentofu` is after `@zukhruf/nx/format`,
 * whose targets it replaces. `@zukhruf/nx/lint` stops with an error when no
 * `@nx/eslint/plugin` entry is before it.
 *
 * `@nx/js/tsx` is not listed on purpose: it is a leftover that the 0.8.730
 * migration removes, so it has no place of its own (#10171).
 */
const pluginOrder = [
  '@nx/js/typescript',
  '@nx/eslint/plugin',
  '@zukhruf/nx/lint',
  '@zukhruf/nx/format',
  '@zukhruf/nx/opentofu',
  '@zukhruf/nx/test',
  '@zukhruf/nx/api-report',
  '@zukhruf/nx/dataset',
  '@nx/js/node',
  '@nx/vite/plugin',
  '@nx/vitest',
  '@zukhruf/nx/prisma',
] as const;

type OrderedPluginName = (typeof pluginOrder)[number];

/** An entry of a plugin whose place in nx.json `pluginOrder` sets. */
type OrderedPlugin =
  | OrderedPluginName
  | (ExpandedPluginConfiguration & { plugin: OrderedPluginName });

/**
 * The plugin entries with `plugin` right after the last plugin that
 * `pluginOrder` lists before it, or first when they register none. The other
 * entries keep their order, and entries that register `plugin` already come
 * back as they are. A plugin with several entries counts at its first one.
 *
 * A plugin that init registers takes its place from the other plugins of init
 * only; any other plugin takes it from every plugin listed before it. The
 * plugins of init are the base order, which existed before the other
 * generators. In an existing workspace, a plugin of another generator may
 * stand anywhere among them, and init and the shipped migrations must keep
 * placing their own plugins where they always did. For example, a repo has
 * `typescript, eslint, vite, vitest`, an older dokploy adds opentofu as the
 * last one, and then init runs: test goes right after format, not after
 * opentofu, behind the web plugins.
 */
export function placePlugin(
  entries: PluginConfiguration[],
  plugin: OrderedPlugin,
): PluginConfiguration[] {
  const names = entries.map(pluginName);
  const name = typeof plugin === 'string' ? plugin : plugin.plugin;
  if (names.includes(name)) return entries;
  const before = pluginOrder.slice(0, pluginOrder.indexOf(name));
  const initNames = new Set(plugins.map(pluginName));
  const anchors = initNames.has(name)
    ? before.filter((earlier) => initNames.has(earlier))
    : before;
  const previous = Math.max(
    -1,
    ...anchors.map((earlier) => names.indexOf(earlier)),
  );
  return entries.toSpliced(previous + 1, 0, plugin);
}

export const unique = <T>(values: T[]) => {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = JSON.stringify(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

type GeneratorDefaults = NonNullable<NxJsonConfiguration['generators']>;

/**
 * Adds the defaults of one collection's generators, for example `@nx/node`,
 * option by option. An option that is there stays, also one that the plugin
 * wrote itself a moment before.
 */
export function mergeGeneratorDefaults(
  generators: GeneratorDefaults | undefined,
  collection: string,
  defaults: Record<string, Record<string, unknown>>,
): GeneratorDefaults {
  const existing: Record<string, Record<string, unknown>> = {
    ...generators?.[collection],
  };
  for (const [generator, options] of Object.entries(defaults)) {
    existing[generator] = addMissingKeys(existing[generator], options);
  }
  return { ...generators, [collection]: existing };
}

/** The options of a target, of which the generators read `env`. Nx types them as `any`. */
export interface TargetOptions {
  [option: string]: unknown;
  env?: Record<string, string>;
}

export type TargetDefault = Partial<TargetConfiguration<TargetOptions>>;

/** Changes each entry of a target default: Nx 24 takes one entry or a list of entries. */
export function updateTargetDefault(
  nxJson: NxJsonConfiguration,
  target: string,
  update: (entry: TargetDefault) => TargetDefault,
): void {
  const targetDefaults: Record<string, TargetDefault | TargetDefault[]> =
    (nxJson.targetDefaults ??= {});
  const current = targetDefaults[target] ?? {};
  targetDefaults[target] = Array.isArray(current)
    ? current.map(update)
    : update(current);
}

/**
 * Merges the keys that the monorepo standard owns into nx.json and keeps the
 * other keys. A list gets the entries that it does not have.
 */
export function mergeNxJson(tree: Tree): void {
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.analytics = false;
    nxJson.tui = { ...nxJson.tui, enabled: false };

    nxJson.namedInputs ??= {};
    for (const [name, inputs] of Object.entries(namedInputs)) {
      nxJson.namedInputs[name] = unique([
        ...(nxJson.namedInputs[name] ?? []),
        ...inputs,
      ]);
    }

    nxJson.plugins = plugins.reduce<PluginConfiguration[]>(
      placePlugin,
      nxJson.plugins ?? [],
    );

    // One typecheck runs the whole gate. "..." keeps the ^typecheck of
    // @nx/js/typescript, because a dependsOn list replaces the list of an
    // earlier source.
    updateTargetDefault(nxJson, 'typecheck', (entry) => ({
      ...entry,
      dependsOn: unique([
        ...(entry.dependsOn ?? []),
        'lint',
        'format:check',
        '...',
      ]),
    }));
    // Nx 24 reports a continuous task that no task depends on as a success,
    // whatever its exit code (handleContinuousTaskExit in
    // packages/nx/src/tasks-runner/task-orchestrator.ts).
    for (const target of ['dev', 'serve', 'preview', 'serve-static']) {
      updateTargetDefault(nxJson, target, (entry) => ({
        ...entry,
        continuous: false,
      }));
    }

    addProductionNodeEnvDefaults(nxJson);
    addGeneratedSourceDefaults(nxJson);
    addMaxCacheSize(nxJson);

    nxJson.sync = { ...nxJson.sync, applyChanges: true };
    return nxJson;
  });
}

/** The targets that read the source of a project, generated code included. */
export const generatedSourceReaders = [
  'typecheck',
  'build',
  'test',
  'lint',
  'dev',
];
/** The cached readers: Nx hashes no gitignored file, so they hash the generated code as a task output. */
const cachedReaders = new Set(['typecheck', 'build', 'lint']);
/** The executor-keyed default that the standard writes (node-app). Nx takes it over the `build` default. */
export const executorReader = '@nx/esbuild:esbuild';

/**
 * A task that reads generated code runs its generator first and hashes its
 * output (ADR 0019). `generate` writes the Prisma client and `sdk` the sdk-it
 * client; Nx skips a dependency on a target that the project does not have.
 * `lint` also waits for the builds of its dependencies, as typed lint reads
 * their types. `...` keeps what the plugins infer. Nx takes one default for a
 * target (an executor key over a name key, never both), so the esbuild default
 * gets the rule too when nx.json has it. init, node-app and the migrations
 * call it.
 */
export function addGeneratedSourceDefaults(nxJson: NxJsonConfiguration): void {
  const targets =
    nxJson.targetDefaults?.[executorReader] === undefined
      ? generatedSourceReaders
      : [...generatedSourceReaders, executorReader];
  for (const target of targets) {
    const reader = target === executorReader ? 'build' : target;
    updateTargetDefault(nxJson, target, (entry) => ({
      ...entry,
      dependsOn: unique([
        ...(entry.dependsOn ?? []),
        'generate',
        '^sdk',
        ...(reader === 'lint' ? ['^build'] : []),
        '...',
      ]),
      ...(cachedReaders.has(reader) && {
        inputs: unique([
          ...(entry.inputs ?? []),
          '...',
          { dependentTasksOutputFiles: '**/*.ts' },
        ]),
      }),
    }));
  }
}

/**
 * Caps the local cache (ADR 0024). Nx's default is a share of the disk, so it
 * trims nothing before the disk is full, and every test target is cached (ADR
 * 0023). 1 GB holds a day of work in every own repo (#6692). A cap that is
 * there stays. init and the add-max-cache-size migration call it.
 */
export function addMaxCacheSize(nxJson: NxJsonConfiguration): void {
  nxJson.maxCacheSize ??= '1GB';
}

/**
 * The production files of a project leave its documentation out, so a test,
 * keyed by the production files of its dependencies, does not rerun for an
 * edit of their documentation (ADR 0023, #7104). A repo with no
 * `production` gets init's. init writes the same list through its named
 * inputs; the exclude-documentation-from-production migration calls it.
 */
export function excludeDocumentationFromProduction(
  nxJson: NxJsonConfiguration,
): void {
  nxJson.namedInputs ??= {};
  nxJson.namedInputs.production = unique([
    ...(nxJson.namedInputs.production ?? production),
    ...documentation,
  ]);
}

/**
 * Every setup runs under production (ADR 0016): the test and serve defaults
 * set NODE_ENV=production, and a NODE_ENV that is there stays. A project
 * target's own env replaces this one, so the web keeps its development and
 * test. init and the node-env-production migration call it.
 */
export function addProductionNodeEnvDefaults(
  nxJson: NxJsonConfiguration,
): void {
  for (const target of ['test', 'serve']) {
    updateTargetDefault(nxJson, target, (entry) => ({
      ...entry,
      options: {
        ...entry.options,
        env: addMissingKeys(entry.options?.env, { NODE_ENV: 'production' }),
      },
    }));
  }
}
