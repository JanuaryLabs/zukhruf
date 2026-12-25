import {
  type ExpandedPluginConfiguration,
  type GeneratorCallback,
  type NxJsonConfiguration,
  type PluginConfiguration,
  type Tree,
  formatFiles,
  installPackagesTask,
  logger,
  readJson,
  runTasksInSerial,
  updateJson,
} from '@nx/devkit';

import { appDirectory, projectNameOf } from '../app-directory.ts';
import initGenerator from '../init/generator.ts';
import {
  mergeGeneratorDefaults,
  placePlugin,
  pluginName,
  unique,
  updateTargetDefault,
} from '../init/nx-json.ts';
import { nxPlugin } from '../nx-plugin.ts';
import { addPortlessProxyEnv } from '../portless-env.ts';
import {
  reactEslintConfig,
  reactResidue,
  reactRootPackages,
  tailwindSyncOverrides,
} from '../react.ts';
import {
  fseventsScript,
  rootDependencyNames,
  settleRootDependencies,
} from '../root-dependencies.ts';
import { appPackageVersions as versions } from '../versions.ts';
import { workspaceScope } from '../workspace-scope.ts';
import {
  appTestTsx,
  appTsx,
  indexHtml,
  mainTsx,
  stylesCss,
  viteConfig,
} from './files.ts';
import { typeCheckRootVitestConfig } from './root-vitest-config.ts';

export interface ReactAppOptions {
  /** The project root, for example `apps/web`. */
  directory: string;
}

interface ProjectPackageJson {
  type?: string;
  sideEffects?: boolean;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  nx?: { targets?: Record<string, unknown> };
}

interface Tsconfig {
  compilerOptions?: { types?: string[]; [option: string]: unknown };
  include?: string[];
  [key: string]: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

type WebPlugin = ExpandedPluginConfiguration & {
  plugin: '@nx/vite/plugin' | '@nx/vitest';
};

const isWebPlugin = (entry: PluginConfiguration): entry is WebPlugin =>
  typeof entry === 'object' &&
  (entry.plugin === '@nx/vite/plugin' || entry.plugin === '@nx/vitest');

/**
 * The generators of Nx append their plugins, so without this a react-app after
 * prisma gives another list than one before it (#10171). A plugin of `earlier`,
 * the entries from before those generators ran, keeps its place.
 */
function placeWebPlugins(tree: Tree, earlier: PluginConfiguration[]): void {
  const registered = new Set(earlier.map(pluginName));
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    const entries = nxJson.plugins ?? [];
    const appended = entries
      .filter(isWebPlugin)
      .filter(({ plugin }) => !registered.has(plugin));
    const moved = new Set<PluginConfiguration>(appended);
    nxJson.plugins = appended.reduce<PluginConfiguration[]>(
      placePlugin,
      entries.filter((entry) => !moved.has(entry)),
    );
    return nxJson;
  });
}

const tailwindSyncGenerator = '@juristr/nx-tailwind-sync:source-directives';

/**
 * A React Router 8 SPA in data mode on Vite: React Compiler, Tailwind 4,
 * precompressed assets, a dev proxy to `/api`, and Vitest component tests.
 * It runs `init` first.
 */
export default async function reactAppGenerator(
  tree: Tree,
  options: ReactAppOptions,
): Promise<GeneratorCallback> {
  const initTask = await initGenerator(tree);
  const scope = workspaceScope(tree);
  const { projectRoot, name, rootOffset } = appDirectory(options.directory);
  const before = rootDependencyNames(tree);
  const plugins = readJson<NxJsonConfiguration>(tree, 'nx.json').plugins ?? [];

  const { applicationGenerator } = nxPlugin('@nx/react');
  const appTask = await applicationGenerator(tree, {
    directory: projectRoot,
    bundler: 'vite',
    style: 'css',
    // react-app writes eslint.config.mjs. In a workspace whose root has a lint
    // target, the linter of Nx also rewrites the one of every other project.
    linter: 'none',
    // Nx would store that linter as the default of the next nx g @nx/react:app.
    skipNxJson: true,
    unitTestRunner: 'none',
    e2eTestRunner: 'none',
    routing: false,
    useReactRouter: false,
    strict: true,
    useProjectJson: false,
    skipFormat: true,
  });
  const projectName = projectNameOf(tree, projectRoot);

  tree.delete(`${projectRoot}/src/app/nx-welcome.tsx`);
  tree.delete(`${projectRoot}/src/app/app.module.css`);
  tree.delete(`${projectRoot}/vite.config.mts`);
  tree.delete(`${projectRoot}/public/favicon.ico`);
  tree.write(`${projectRoot}/index.html`, indexHtml(name));
  tree.write(`${projectRoot}/src/styles.css`, stylesCss);
  tree.write(`${projectRoot}/src/main.tsx`, mainTsx);
  tree.write(`${projectRoot}/src/app/app.tsx`, appTsx(name));
  tree.write(`${projectRoot}/src/app/app.test.tsx`, appTestTsx);
  tree.write(
    `${projectRoot}/vite.config.ts`,
    viteConfig(name, projectRoot, rootOffset),
  );
  tree.write(
    `${projectRoot}/eslint.config.mjs`,
    reactEslintConfig(rootOffset, ['react-router']),
  );
  // tsc --build writes to out-tsc, so its output stays out of Vite's dist.
  updateJson(tree, `${projectRoot}/tsconfig.app.json`, (config: Tsconfig) => {
    config.compilerOptions = {
      ...config.compilerOptions,
      outDir: 'out-tsc',
      tsBuildInfoFile: 'out-tsc/tsconfig.app.tsbuildinfo',
    };
    return config;
  });
  writeProjectPackageJson(tree, { projectRoot, name, projectName, scope });

  const testTask = await addComponentTests(tree, projectRoot, projectName);
  placeWebPlugins(tree, plugins);
  mergeReactNxJson(tree);

  settleRootDependencies(tree, before, {
    devDependencies: {
      ...reactRootPackages,
      '@juristr/nx-tailwind-sync': versions['@juristr/nx-tailwind-sync'],
      '@testing-library/dom': versions['@testing-library/dom'],
      '@testing-library/jest-dom': versions['@testing-library/jest-dom'],
      '@testing-library/react': versions['@testing-library/react'],
      '@types/node': versions['@types/node'],
      tslib: versions.tslib,
      '@vitest/coverage-v8': versions['@vitest/coverage-v8'],
      'happy-dom': versions['happy-dom'],
      'prettier-plugin-tailwindcss': versions['prettier-plugin-tailwindcss'],
      vitest: versions.vitest,
    },
    // The UI of Vitest: no target runs it.
    residue: [...reactResidue, '@vitest/ui'],
    allowScripts: fseventsScript,
    overrides: tailwindSyncOverrides,
  });

  await formatFiles(tree);
  await addTailwindPrettierPlugin(tree);
  return runTasksInSerial(initTask, appTask, testTask, () =>
    installPackagesTask(tree),
  );
}

interface ProjectIdentity {
  projectRoot: string;
  name: string;
  projectName: string;
  scope: string;
}

function writeProjectPackageJson(tree: Tree, app: ProjectIdentity): void {
  updateJson(
    tree,
    `${app.projectRoot}/package.json`,
    (packageJson: ProjectPackageJson) => {
      packageJson.type = 'module';
      packageJson.sideEffects = false;
      packageJson.scripts = {};
      packageJson.dependencies = {
        ...packageJson.dependencies,
        react: versions.react,
        'react-dom': versions['react-dom'],
        'react-router': versions['react-router'],
      };
      packageJson.devDependencies = {
        ...packageJson.devDependencies,
        'vite-plugin-compression2': versions['vite-plugin-compression2'],
      };
      packageJson.nx = {
        ...packageJson.nx,
        targets: {
          ...packageJson.nx?.targets,
          portless: {
            command: `portless --name ${app.name}.${app.scope} -- nx run ${app.projectName}:dev --output-style=stream-without-prefixes`,
          },
          // Vite under NODE_ENV=production turns React Fast Refresh off in the
          // dev server, so the two dev servers of the web get development, on
          // this project only (ADR 0016).
          dev: { options: { env: { NODE_ENV: 'development' } } },
          serve: { options: { env: { NODE_ENV: 'development' } } },
        },
      };
      return packageJson;
    },
  );
}

/**
 * Vitest component tests. vite.config.ts holds the `test` block, so
 * @nx/vitest writes no Vite config; it registers its plugin, which infers the
 * test target, and writes tsconfig.spec.json.
 */
async function addComponentTests(
  tree: Tree,
  projectRoot: string,
  projectName: string,
): Promise<GeneratorCallback> {
  const testDefault = readJson<NxJsonConfiguration>(tree, 'nx.json')
    .targetDefaults?.['test'];
  const { configurationGenerator } = nxPlugin('@nx/vitest/generators');
  const task = await configurationGenerator(tree, {
    project: projectName,
    uiFramework: 'react',
    testEnvironment: 'happy-dom',
    coverageProvider: 'v8',
    skipViteConfig: true,
    skipFormat: true,
  });
  for (const step of typeCheckRootVitestConfig(tree)) logger.warn(step);

  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    // In a TS solution workspace, @nx/vitest adds ^build to the test default.
    // The test default stays as init wrote it (ADR 0019).
    if (testDefault === undefined) {
      delete nxJson.targetDefaults?.['test'];
    } else {
      nxJson.targetDefaults = { ...nxJson.targetDefaults, test: testDefault };
    }
    // `vitest` alone watches in a terminal; the test target runs once.
    nxJson.plugins = (nxJson.plugins ?? []).map((entry) => {
      if (pluginName(entry) !== '@nx/vitest') return entry;
      const options =
        typeof entry === 'object' && isRecord(entry.options)
          ? entry.options
          : {};
      return { plugin: '@nx/vitest', options: { ...options, testMode: 'run' } };
    });
    return nxJson;
  });

  // The project target, not a target default: a default with a list entry
  // replaces the cwd, cache and inputs of the inferred target (Nx 24).
  // Production loads the React build that has no act(), so the component
  // tests get test, on this project only (ADR 0016). It has no dependsOn: the
  // test default of init runs the generated client first (ADR 0019).
  updateJson(
    tree,
    `${projectRoot}/package.json`,
    (packageJson: ProjectPackageJson) => {
      packageJson.nx = {
        ...packageJson.nx,
        targets: {
          ...packageJson.nx?.targets,
          test: { options: { env: { NODE_ENV: 'test' } } },
        },
      };
      return packageJson;
    },
  );

  // The spec tsconfig of @nx/vitest has no JSX and no DOM lib, lists only the
  // test files though the tests import the app, and lacks the jest-dom
  // matcher types that setupFiles registers.
  updateJson(tree, `${projectRoot}/tsconfig.spec.json`, (config: Tsconfig) => {
    config.compilerOptions = {
      ...config.compilerOptions,
      jsx: 'react-jsx',
      lib: ['ES2020', 'DOM', 'DOM.Iterable', 'DOM.AsyncIterable', 'ESNext'],
      types: unique([
        ...(config.compilerOptions?.types ?? []).filter(
          (type) => type !== 'vitest/globals',
        ),
        '@testing-library/jest-dom/vitest',
      ]),
    };
    config.include = unique([
      ...(config.include ?? []),
      'src/**/*.ts',
      'src/**/*.tsx',
    ]);
    return config;
  });
  return task;
}

/**
 * The nx.json keys of a React app: the Tailwind sync generator writes the
 * `@source` lines of styles.css before a build, dev or serve, and the
 * defaults of `nx g @nx/react:*`.
 */
function mergeReactNxJson(tree: Tree): void {
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.sync = {
      ...nxJson.sync,
      generatorOptions: {
        ...nxJson.sync?.generatorOptions,
        [tailwindSyncGenerator]: { additionalStylePaths: ['styles.css'] },
      },
    };
    for (const target of ['build', 'dev', 'serve']) {
      updateTargetDefault(nxJson, target, (entry) => ({
        ...entry,
        syncGenerators: unique([
          ...(entry.syncGenerators ?? []),
          tailwindSyncGenerator,
        ]),
      }));
    }
    addPortlessProxyEnv(nxJson);
    nxJson.generators = mergeGeneratorDefaults(nxJson.generators, '@nx/react', {
      application: {
        style: 'css',
        linter: 'eslint',
        bundler: 'vite',
        unitTestRunner: 'none',
        e2eTestRunner: 'none',
        routing: false,
      },
      component: { style: 'css' },
      library: { style: 'css', linter: 'eslint', unitTestRunner: 'none' },
    });
    return nxJson;
  });
}

/**
 * Sorts the Tailwind classes with the formatter. It runs after formatFiles,
 * because Prettier loads each plugin of .prettierrc and the install callback
 * installs this one, so it formats .prettierrc itself, with no plugin.
 */
async function addTailwindPrettierPlugin(tree: Tree): Promise<void> {
  if (!tree.exists('.prettierrc')) return;
  const config = readJson<{ plugins?: string[] }>(tree, '.prettierrc');
  config.plugins = unique([
    ...(config.plugins ?? []),
    'prettier-plugin-tailwindcss',
  ]);
  const { format } = await import('prettier');
  tree.write(
    '.prettierrc',
    await format(JSON.stringify(config), { parser: 'json' }),
  );
}
