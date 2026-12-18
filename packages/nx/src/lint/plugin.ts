import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';

import {
  type CreateNodes,
  type CreateNodesContext,
  type ExpandedPluginConfiguration,
  type TargetConfiguration,
  createNodesFromFiles,
  normalizePath,
  readJsonFile,
} from '@nx/devkit';
import {
  findMatchingConfigFiles,
  globWithWorkspaceContext,
  mergeTargetConfigurations,
  readTargetDefaultsForTarget,
  resolveCommandSyntacticSugar,
} from '@nx/devkit/internal';

import { workspaceInput } from '../inputs/workspace-input.ts';
import { projectRootFiles } from '../project-roots.ts';

const eslintPlugin = '@nx/eslint/plugin';

const overridesTarget = 'lint:overrides';

type Inputs = NonNullable<TargetConfiguration['inputs']>;

/**
 * Gives each root that `@nx/eslint/plugin` lints a `lint:overrides` target,
 * which fails when an ESLint config makes a rule of `@zukhruf/eslint` weaker
 * than its preset, and makes that lint depend on it. Adds the packages of
 * `@zukhruf/eslint` to the inputs of both (ADR 0006). The lint target gets no
 * executor and no command, so Nx merges it into the one of
 * `@nx/eslint/plugin`.
 */
export const createNodes: CreateNodes = [
  '{package.json,**/package.json,project.json,**/project.json}',
  async (configFiles, options, context) => {
    const eslint = eslintPackage(context.workspaceRoot);
    const ours = [
      ...eslintPackageInputs(eslint),
      ...testDefaultsInputs(context.workspaceRoot),
    ];
    const entries = eslintEntries(context);
    const linted = await lintedRoots(context, entries, ours);
    const nested = projectRootFiles(configFiles, context.workspaceRoot).filter(
      (file) => dirname(file) !== '.',
    );
    const rootConfigs = await rootEslintConfigs(context.workspaceRoot);
    const ignored = await rootIgnorePatterns(context.workspaceRoot);
    const rootTargetNames = new Set(
      entries.entries.map(({ options }) => targetName(options)),
    );
    return createNodesFromFiles(
      (file) => {
        if (file === rootManifest) {
          return {
            projects: {
              '.': {
                targets: Object.fromEntries(
                  [...rootTargetNames].map((name) => [
                    name,
                    rootLint(ignored, nested, rootConfigs, ours),
                  ]),
                ),
              },
            },
          };
        }
        const root = dirname(file);
        const lints = linted.get(root);
        if (lints === undefined) {
          return {};
        }
        return {
          projects: {
            [root]: {
              targets: {
                ...Object.fromEntries(
                  [...lints.keys()].map((name) => [
                    name,
                    {
                      inputs: ['...', ...ours],
                      dependsOn: [overridesTarget],
                    },
                  ]),
                ),
                [overridesTarget]: {
                  command: overridesCommand(
                    eslint,
                    context.workspaceRoot,
                    root,
                  ),
                  options: { cwd: root },
                  cache: true,
                  inputs: unique([...lints.values()].flat()),
                  outputs: [],
                },
              },
            },
          },
        };
      },
      rootConfigs.length === 0 ? nested : [...nested, rootManifest],
      options,
      context,
    );
  },
];

const rootManifest = 'package.json';

/**
 * The lint of the workspace root: the files that no other project holds.
 * Nx gives a file to the deepest project root above it, so `eslint .` skips
 * each other root. `@nx/eslint/plugin` gives the root no lint unless it has a
 * `src` or `lib` folder (`plugin.js:323`). Nx names the root project from the
 * root `package.json` (ADR 0035). `eslint .` also skips what the root ignore
 * files ignore, which flat config never reads (#9291).
 */
function rootLint(
  ignorePatterns: readonly string[],
  nested: readonly string[],
  configs: readonly string[],
  ours: Inputs,
): TargetConfiguration {
  const roots = [...new Set(nested.map((file) => dirname(file)))]
    .sort()
    .map((root) => `${root}/`);
  return {
    command: [
      'eslint .',
      ...[...ignorePatterns, ...roots].map((pattern) =>
        shellArgument(`--ignore-pattern=${pattern}`),
      ),
    ].join(' '),
    options: { cwd: '.' },
    cache: true,
    inputs: [
      'default',
      ...ours,
      ...configs.map((config) => `{workspaceRoot}/${config}`),
      { externalDependencies: ['eslint'] },
    ],
    outputs: [],
  };
}

// Nx leaves out of its file map, so out of the root's `default` input, the
// files that the root `.gitignore` and `.nxignore` match, and so does its
// walk of a nested `.gitignore`. ESLint reads none of them: a flat config
// takes them through `includeIgnoreFile` of `@eslint/compat`, and the CLI has
// no `--ignore-path` any more. A nested ignore file is not read here; it
// mostly sits in a project root, which the target ignores whole.
const rootIgnoreFiles = ['.gitignore', '.nxignore'];

/**
 * The patterns of the root ignore files, as `includeIgnoreFile` of
 * `@eslint/compat` 2.1.1 reads them (`dist/esm/index.js:553-568`): each line
 * trimmed, blank lines and comments left out, each converted to a minimatch
 * pattern relative to the root.
 */
async function rootIgnorePatterns(workspaceRoot: string) {
  const texts = await Promise.all(
    rootIgnoreFiles.map((file) => ignoreFileText(join(workspaceRoot, file))),
  );
  return texts
    .flatMap((text) => text.split(/\r?\n/u))
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map(minimatchPattern);
}

async function ignoreFileText(path: string) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

/**
 * A gitignore pattern as a minimatch pattern relative to the ignore file's
 * folder. A copy of `convertIgnorePatternToMinimatch` of `@eslint/compat`
 * 2.1.1 (`dist/esm/index.js:503-542`), which `@zukhruf/nx` does not depend on
 * (#9291): a pattern with no slash but a trailing one matches at any depth,
 * a leading slash anchors it, `{` and `(` are literal in gitignore and are
 * escaped for minimatch, and a trailing `/**` matches inside too.
 */
function minimatchPattern(pattern: string) {
  const negated = pattern.startsWith('!');
  const prefix = negated ? '!' : '';
  const body = (negated ? pattern.slice(1) : pattern).trimEnd();
  if (['', '**', '/**', '**/'].includes(body)) {
    return `${prefix}${body}`;
  }
  const slash = body.indexOf('/');
  const everywhere = slash < 0 || slash === body.length - 1 ? '**/' : '';
  const anchored = slash === 0 ? body.slice(1) : body;
  const escaped = anchored.replaceAll(
    /(?=((?:\\.|[^{(])*))\1([{(])/guy,
    String.raw`$1\$2`,
  );
  const inside = body.endsWith('/**') ? '/*' : '';
  return `${prefix}${everywhere}${escaped}${inside}`;
}

// Nx runs the command in a shell. An argument with a character outside this
// set is put in double quotes, which keep a glob and a space for both `sh` and
// `cmd.exe`, with the characters `sh` reads inside them escaped.
function shellArgument(argument: string) {
  return /^[\w@%+=:,./-]+$/u.test(argument)
    ? argument
    : `"${argument.replaceAll(/["$`\\]/gu, String.raw`\$&`)}"`;
}

// The flat config names of `@nx/eslint` (`utils/flat-config.js`
// `eslintFlatConfigFilenames`). Its `./internal` export holds them, but its
// load adds about 130 ms to each graph (measured 2026-12-16).
async function rootEslintConfigs(workspaceRoot: string) {
  return globWithWorkspaceContext(workspaceRoot, [
    'eslint.config.{js,mjs,cjs,ts,mts,cts}',
  ]);
}

/**
 * The roots that each `@nx/eslint/plugin` entry gives its lint target, with
 * the final inputs of that target, by the target's name. A plugin cannot read the
 * targets of another plugin (`public-api.d.ts:6-9`), and a target with a
 * `dependsOn` but no command becomes an `nx:noop` target where
 * `@nx/eslint/plugin` gives none (`target-normalization.js:169-181`). So this
 * plugin runs the `createNodes` of `@nx/eslint/plugin` itself, on the files
 * that Nx gives that entry: the files its pattern matches, then its
 * `include` and `exclude` (`retrieve-workspace-files.js` `globPluginFiles`,
 * `project-configuration-utils.js:64`).
 */
async function lintedRoots(
  context: CreateNodesContext,
  {
    entries,
    eslintNodes: [pattern, eslintNodes],
  }: ReturnType<typeof eslintEntries>,
  ours: Inputs,
) {
  const files = await globWithWorkspaceContext(context.workspaceRoot, [
    pattern,
  ]);
  const linted = new Map<string, Map<string, Inputs>>();
  for (const entry of entries) {
    const name = targetName(entry.options);
    // An entry with no `include` or `exclude` filters nothing: Nx matches an
    // empty list as it matches none (`project-configuration-utils.js:288`).
    const results = await eslintNodes(
      findMatchingConfigFiles(files, entry.include ?? [], entry.exclude ?? []),
      entry.options,
      context,
    );
    for (const [, { projects }] of results) {
      for (const [root, { targets }] of Object.entries(projects ?? {})) {
        // `@nx/eslint/plugin` gives each lint target its inputs
        // (`plugin.js:364`).
        const lint = targets?.[name];
        if (lint?.inputs !== undefined) {
          const names = linted.get(root) ?? new Map<string, Inputs>();
          linted.set(
            root,
            names.set(
              name,
              finalInputs(
                name,
                resolveCommandSyntacticSugar(lint, root),
                lint.inputs,
                ours,
                context.nxJsonConfiguration,
              ),
            ),
          );
        }
      }
    }
  }
  return linted;
}

/**
 * The inputs that Nx gives the lint target `name`: those of
 * `@nx/eslint/plugin`, then this plugin's, then the `targetDefaults` that Nx
 * resolves for the target's name and executor
 * (`project-configuration/target-defaults.js` `createTargetDefaultsResults`,
 * layered after the plugins of nx.json), each merged as Nx merges a layer
 * (`target-merging.js` `mergeTargetConfigurations`). Nx matches
 * `targetDefaults` by the target's name, so `lint:overrides` takes them from
 * here. A default with a `projects` filter cannot match: a plugin does not know
 * the project's name.
 */
function finalInputs(
  name: string,
  { executor }: TargetConfiguration,
  inputs: Inputs,
  ours: Inputs,
  { targetDefaults }: CreateNodesContext['nxJsonConfiguration'],
) {
  const plugins = mergeTargetConfigurations(
    { inputs: ['...', ...ours] },
    { inputs },
  );
  const defaults = readTargetDefaultsForTarget(name, targetDefaults, executor, {
    sourcePlugin: eslintPlugin,
  });
  const merged =
    defaults?.inputs === undefined
      ? plugins
      : mergeTargetConfigurations({ inputs: defaults.inputs }, plugins);
  // Both layers carry inputs, so the merge keeps them.
  return merged.inputs ?? [];
}

function unique(inputs: Inputs) {
  return [
    ...new Map(inputs.map((input) => [JSON.stringify(input), input])).values(),
  ];
}

// A plugin sees neither the targets of another plugin nor its own entry
// (`public-api.d.ts:6-9`), and a later plugin wins the merge. So this plugin
// finds its own entries the way Nx resolves a plugin
// (`in-process-loader.js:42,51`) and checks that each `@nx/eslint/plugin`
// entry comes first. A wrong order loses the inputs with no message.
function eslintEntries({
  nxJsonConfiguration,
  workspaceRoot,
}: CreateNodesContext) {
  // `plugins` is optional in `nx-json.d.ts`; with no list, this plugin is
  // not listed, and the check below stops.
  const entries: ExpandedPluginConfiguration[] = (
    nxJsonConfiguration.plugins ?? []
  ).map((entry) => (typeof entry === 'string' ? { plugin: entry } : entry));
  const self = import.meta.filename;
  const paths = [join(workspaceRoot, '.nx', 'installation'), workspaceRoot];
  const eslintEntries = entries.filter(
    (entry) => entry.plugin === eslintPlugin,
  );
  const eslintIndexes = entries.flatMap((entry, index) =>
    entry.plugin === eslintPlugin ? [index] : [],
  );
  const selfIndexes = entries.flatMap((entry, index) =>
    entry.plugin !== eslintPlugin && resolvesTo(entry.plugin, paths, self)
      ? [index]
      : [],
  );
  if (
    selfIndexes.length === 0 ||
    eslintEntries.length === 0 ||
    Math.max(...eslintIndexes) > Math.min(...selfIndexes)
  ) {
    throw new Error(
      `@zukhruf/nx/lint must come after each ${eslintPlugin} entry in the plugins of nx.json, or the lint inputs are lost. List @zukhruf/nx/lint after each ${eslintPlugin} entry. A workspace that builds @zukhruf/nx lists this plugin by path, for example "./packages/nx/src/lint/plugin.ts": Nx resolves a package of the workspace by name with the customConditions of the root tsconfig, and this check does not.`,
    );
  }
  // Nx loads `@nx/eslint/plugin` from the same paths
  // (`in-process-loader.js:42,51`), so both run the same `createNodes`.
  const require = createRequire(self);
  const loaded: { createNodes: CreateNodes } = require(
    require.resolve(eslintPlugin, { paths }),
  );
  return { entries: eslintEntries, eslintNodes: loaded.createNodes };
}

type EslintPackage =
  | { readonly kind: 'installed' }
  | {
      readonly kind: 'source';
      readonly manifest: string;
      readonly input: string;
    };

function eslintPackage(workspaceRoot: string): EslintPackage {
  const manifest = eslintManifest(workspaceRoot);
  const folder = workspaceInput(workspaceRoot, dirname(manifest));
  if (folder.kind === 'outside') {
    throw new Error(
      `@zukhruf/eslint resolves to ${dirname(manifest)}, outside the workspace and outside node_modules, for example through npm link. Nx has no lockfile node for such a package, so @zukhruf/nx/lint cannot hash it. Install @zukhruf/eslint from the registry.`,
    );
  }
  return folder.kind === 'installed'
    ? folder
    : { kind: 'source', manifest, input: folder.input };
}

// An installed host runs the bin of `@zukhruf/eslint`, which run-commands
// finds on the PATH it gives a task (`node_modules/.bin`). A workspace that
// holds `@zukhruf/eslint` as its own source runs that source, as it lints
// itself with it.
function overridesCommand(
  eslint: EslintPackage,
  workspaceRoot: string,
  root: string,
) {
  const project = '--project {projectName}';
  if (eslint.kind === 'installed') {
    return `zukhruf-eslint-overrides ${project}`;
  }
  const cli = relative(
    join(realpathSync(workspaceRoot), root),
    join(dirname(eslint.manifest), 'src', 'overrides', 'cli.ts'),
  );
  return `node --conditions=@zukhruf/source ${normalizePath(cli)} ${project}`;
}

// A string entry has no options, and the fallback is the one of
// `@nx/eslint/plugin` itself (`plugin.js:405`).
function targetName(options: unknown) {
  return typeof options === 'object' &&
    options !== null &&
    'targetName' in options &&
    typeof options.targetName === 'string'
    ? options.targetName
    : 'lint';
}

function notFound(error: unknown) {
  return (
    Error.isError(error) && 'code' in error && error.code === 'MODULE_NOT_FOUND'
  );
}

function resolvesTo(spec: string, paths: string[], self: string) {
  try {
    return createRequire(self).resolve(spec, { paths }) === self;
  } catch (error) {
    // Another entry that Node cannot resolve is not this plugin; Nx reports
    // it on its own.
    if (notFound(error)) {
      return false;
    }
    throw error;
  }
}

// An installed package has a node in the lockfile, and its edges reach each
// peer and dependency (`npm-parser.js:155-170`). A package of the workspace
// has no node (`"link": true`), so its source and its names are the inputs.
function eslintPackageInputs(eslint: EslintPackage) {
  if (eslint.kind === 'installed') {
    return [{ externalDependencies: ['@zukhruf/eslint'] }];
  }
  const { manifest, input } = eslint;
  const { dependencies, peerDependencies } = readJsonFile<{
    dependencies: Record<string, string>;
    peerDependencies: Record<string, string>;
  }>(manifest);
  return [
    `${input}/src/**/*`,
    {
      externalDependencies: [
        ...Object.keys(dependencies),
        ...Object.keys(peerDependencies),
      ],
    },
  ];
}

// `zukhruf/no-short-test-timeout` reads the defaults of the test plugin from
// the test.json of this package. Installed, the lockfile node of this package
// keys it; as the workspace's own source, its path does; Nx hashes no file
// outside the workspace (#7054).
function testDefaultsInputs(workspaceRoot: string) {
  const defaults = workspaceInput(
    workspaceRoot,
    join(import.meta.dirname, '..', '..', 'test.json'),
  );
  if (defaults.kind === 'installed') {
    return [{ externalDependencies: ['@zukhruf/nx'] }];
  }
  return defaults.kind === 'source' ? [defaults.input] : [];
}

// The workspace's ESLint config loads `@zukhruf/eslint`, so it resolves from
// the workspace root.
function eslintManifest(workspaceRoot: string) {
  try {
    return createRequire(join(workspaceRoot, 'package.json')).resolve(
      '@zukhruf/eslint/package.json',
    );
  } catch (error) {
    if (notFound(error)) {
      throw new Error(
        `@zukhruf/nx/lint cannot resolve @zukhruf/eslint from ${workspaceRoot}. Install @zukhruf/eslint: without it, lint has no inputs for its lint packages.`,
        { cause: error },
      );
    }
    throw error;
  }
}
