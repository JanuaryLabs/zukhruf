import {
  type GeneratorCallback,
  type Tree,
  formatFiles,
  installPackagesTask,
  logger,
  readJson,
  runTasksInSerial,
  updateJson,
  writeJson,
} from '@nx/devkit';

import { appDirectory } from '../app-directory.ts';
import initGenerator from '../init/generator.ts';
import { mountPackage } from '../pair/web-service.ts';
import {
  rootDependencyNames,
  settleRootDependencies,
} from '../root-dependencies.ts';
import { appPackageVersions as versions } from '../versions.ts';
import { workspaceScope } from '../workspace-scope.ts';
import {
  eslintConfig,
  libraryTsconfig,
  overridesOf,
  rootTsconfig,
  specTsconfig,
} from './files.ts';

export interface LibraryOptions {
  /** The package name, in the workspace scope, for example `@acme/signals`. */
  importPath: string;
  /** `public` publishes the package to npm; `private` keeps it out of every release. */
  visibility: 'public' | 'private';
  /** One sentence for the package.json description. */
  description: string;
  /** The package folder. Defaults to `packages/<name without the scope>`. */
  directory?: string;
  /** Nx project tags, separated by commas. */
  tags?: string;
}

interface PackageJson {
  name?: string;
  license?: string;
  repository?: string | { url?: string };
}

interface Tsconfig {
  compilerOptions?: Record<string, unknown>;
  references?: { path: string }[];
}

/**
 * A Node library package, in the shape of zukhruf's packages: tsc builds
 * `src` to `dist`, the export map lists the workspace's source condition
 * first, and the package's own tsconfig adds what Node needs on top of the
 * base (ADR 0028). It runs `init` first. A second run keeps the package as it
 * is.
 */
export default async function libraryGenerator(
  tree: Tree,
  options: LibraryOptions,
): Promise<GeneratorCallback> {
  const initTask = await initGenerator(tree);
  const scope = workspaceScope(tree);
  const match = /^@([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*)$/.exec(
    options.importPath,
  );
  const packageScope = match?.[1];
  const name = match?.[2];
  if (packageScope === undefined || name === undefined) {
    throw new Error(
      `The import path ${JSON.stringify(options.importPath)} is not a scoped package name, for example "@${scope}/signals".`,
    );
  }
  if (packageScope !== scope) {
    throw new Error(
      `The import path ${JSON.stringify(options.importPath)} is not in the workspace scope @${scope}.`,
    );
  }
  const { projectRoot, rootOffset } = appDirectory(
    options.directory ?? `packages/${name}`,
  );

  const packageJsonPath = `${projectRoot}/package.json`;
  if (tree.exists(packageJsonPath)) {
    const existing = readJson<PackageJson>(tree, packageJsonPath);
    if (existing.name !== options.importPath) {
      throw new Error(
        existing.name === undefined
          ? `${packageJsonPath} already exists and has no name.`
          : `${projectRoot} already belongs to ${existing.name}.`,
      );
    }
    return initTask;
  }

  const root = readJson<PackageJson>(tree, 'package.json');
  const { license } = root;
  const repositoryUrl =
    typeof root.repository === 'string'
      ? root.repository
      : root.repository?.url;
  // npm provenance refuses a publish whose repository.url is not the
  // repository of the workflow (package-json/require-repository and
  // manifest/require-repository-directory in @zukhruf/eslint/nx).
  if (options.visibility === 'public' && repositoryUrl === undefined) {
    throw new Error(
      `A public package needs the repository of the workspace. Run nx g @zukhruf/nx:init --repository=https://github.com/<owner>/<repo>, or add "repository": { "type": "git", "url": "https://github.com/<owner>/<repo>" } to the root package.json, and run the generator again.`,
    );
  }
  writeJson(tree, packageJsonPath, {
    name: options.importPath,
    version: '0.1.0',
    description: options.description,
    ...(license === undefined ? {} : { license }),
    ...(options.visibility === 'public' && repositoryUrl !== undefined
      ? {
          repository: {
            type: 'git',
            url: repositoryUrl,
            directory: projectRoot,
          },
        }
      : {}),
    ...(options.visibility === 'private' ? { private: true } : {}),
    type: 'module',
    exports: {
      './package.json': './package.json',
      '.': {
        [`@${scope}/source`]: './src/index.ts',
        types: './dist/index.d.ts',
        import: './dist/index.js',
        default: './dist/index.js',
      },
    },
    files: ['dist', '!dist/spec/**', '!**/*.tsbuildinfo', '!**/*.test.*'],
    ...(options.visibility === 'public'
      ? { publishConfig: { access: 'public' } }
      : {}),
  });

  const base =
    readJson<Tsconfig>(tree, 'tsconfig.base.json').compilerOptions ?? {};
  const overrides = overridesOf(base);
  // `types: ["node"]` needs @types/node, as node-app adds it; a version that
  // is there stays.
  if ('types' in overrides) {
    settleRootDependencies(tree, rootDependencyNames(tree), {
      devDependencies: { '@types/node': versions['@types/node'] },
    });
  }
  writeJson(tree, `${projectRoot}/tsconfig.json`, rootTsconfig(rootOffset));
  writeJson(
    tree,
    `${projectRoot}/tsconfig.lib.json`,
    libraryTsconfig(rootOffset, overrides),
  );
  writeJson(
    tree,
    `${projectRoot}/tsconfig.spec.json`,
    specTsconfig(rootOffset, overrides),
  );
  writeJson(tree, `${projectRoot}/project.json`, {
    name,
    $schema: `${rootOffset}node_modules/nx/schemas/project-schema.json`,
    sourceRoot: `${projectRoot}/src`,
    projectType: 'library',
    tags: (options.tags ?? '')
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag !== ''),
  });
  if (!tree.exists(`${projectRoot}/src/index.ts`)) {
    tree.write(`${projectRoot}/src/index.ts`, 'export {};\n');
  }
  if (!tree.exists(`${projectRoot}/eslint.config.mjs`)) {
    tree.write(`${projectRoot}/eslint.config.mjs`, eslintConfig(rootOffset));
  }

  updateJson(tree, 'tsconfig.json', (tsconfig: Tsconfig) => {
    const path = `./${projectRoot}`;
    const references = tsconfig.references ?? [];
    if (!references.some((reference) => reference.path === path)) {
      references.push({ path });
    }
    tsconfig.references = references;
    return tsconfig;
  });

  for (const step of mountPackage(tree, projectRoot)) logger.warn(step);

  await formatFiles(tree);
  return runTasksInSerial(initTask, () => installPackagesTask(tree, true));
}
