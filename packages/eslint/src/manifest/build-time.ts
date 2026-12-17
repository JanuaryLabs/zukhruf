import { join, posix } from 'node:path';

import {
  type FileData,
  type ProjectFileMap,
  type ProjectGraphProjectNode,
  workspaceRoot,
} from '@nx/devkit';
import * as ts from 'typescript';

import { BUILD_TIME } from '../nx-policy/dependency-policy.ts';
import { isRecord } from '../unknown-values.ts';
import type { FileMapReader } from '../workspace/nx-file-map.ts';
import { readJson } from '../workspace/project-manifest.ts';
import {
  buildOptionPaths,
  builtFrom,
  projectCompilerOptions,
} from './built-sources.ts';
import { type ModuleImports, SCRIPT, literalGlob } from './module-imports.ts';
import { exportTargets } from './package-exports.ts';

/** The extensions `@react-router/dev` tries for a route config, in its order (`entryExts`, 7.18). */
const ROUTE_CONFIG_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.mts'];

/** React Router's config at a project root, as `@react-router/dev` looks it up. */
const REACT_ROUTER_CONFIG = /^react-router\.config\.[cm]?[jt]s$/;

/** The value of the `appDirectory` property that React Router's config sets as a string, if any. */
function appDirectoryIn(text: string): string | undefined {
  const source = ts.createSourceFile('config.ts', text, ts.ScriptTarget.Latest);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'appDirectory' &&
      ts.isStringLiteralLike(node.initializer)
    ) {
      found = node.initializer.text;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * The files of one project that run only when it builds: React Router's route
 * config, and the modules that only build-time files (a config, the root
 * build script, the route config) import, directly or through each other.
 *
 * The route config counts only in a project that uses React Router (a
 * `react-router.config.*` at its root, or `@react-router/dev` in its
 * manifest), at `<appDirectory>/routes.<extension>`, with `appDirectory`
 * read from that config (`app` by default). It is build-time only when no
 * other file that the check counts imports it.
 *
 * A module that build-time files import is build-time only when the shipped
 * code does not reach it: the walk starts at the entries that the build
 * names (the build target's `main` and `additionalEntryPoints`, and each
 * script that the manifest's `exports`, `imports`, `main`, `module` and `bin`
 * name, a built one mapped back to its source through a tsconfig's `outDir`
 * and `rootDir`). A test's import decides nothing. When the entries cannot
 * all be named, or a shipped module loads modules that the walk cannot name
 * (a load by pattern, a file that is no module, a tsconfig `paths` alias),
 * every module may ship, so none is build-time only.
 */
export class BuildTimeFiles {
  /** The build-time files, as workspace-relative `ignoredFiles` globs. */
  readonly globs: readonly string[];
  private readonly project: ProjectGraphProjectNode;
  private readonly imports: ModuleImports;
  private readonly files: ReadonlySet<string>;
  private readonly manifest: unknown;
  private readonly tsconfigs: readonly ts.CompilerOptions[];

  constructor(
    project: ProjectGraphProjectNode,
    fileMap: ProjectFileMap,
    counted: readonly FileData[],
    buildTargets: readonly string[],
    imports: ModuleImports,
    nx: FileMapReader,
  ) {
    this.project = project;
    this.imports = imports;
    const { root } = project.data;
    const own = fileMap[project.name] ?? [];
    this.files = new Set(own.map(({ file }) => file));
    this.manifest = readJson(join(workspaceRoot, root, 'package.json'));
    const target = buildTargets
      .map((name) => project.data.targets?.[name])
      .find((found) => found !== undefined);
    const options = isRecord(target?.options) ? target.options : {};
    this.tsconfigs = projectCompilerOptions(
      root,
      buildOptionPaths(options, 'tsConfig', root),
    );
    const routeConfig = this.routeConfig();
    const roots = new Set([
      ...nx
        .filterUsingGlobPatterns(root, own, BUILD_TIME)
        .map(({ file }) => file),
      ...(routeConfig === undefined ? [] : [routeConfig]),
    ]);
    if (roots.size === 0) {
      this.globs = [];
      return;
    }
    const shipping = new Set(
      counted
        .map(({ file }) => file)
        .filter((file) => SCRIPT.test(file) && !roots.has(file)),
    );
    // Any counted file may ship until the entries say otherwise. React
    // Router's build loads the route config; shipped code loads it only by
    // naming it, so a load the walk cannot name does not keep it.
    const routeConfigShips =
      routeConfig !== undefined &&
      [...shipping].some((file) =>
        this.importedFiles(file).includes(routeConfig),
      );
    const exempt =
      routeConfig === undefined || routeConfigShips ? [] : [routeConfig];
    const entries = this.entries(options);
    const shipped = entries && this.closure(entries);
    if (
      !shipped ||
      [...shipped].some((file) => this.loadsUnnamed(file)) ||
      (routeConfig !== undefined && shipped.has(routeConfig))
    ) {
      this.globs = exempt.map(literalGlob);
      return;
    }
    const builtOnly = [...this.closure(roots)].filter(
      (file) => shipping.has(file) && !shipped.has(file),
    );
    this.globs = [...exempt, ...builtOnly].map(literalGlob);
  }

  /**
   * React Router's route config of the project, when it uses React Router:
   * `<appDirectory>/routes.<extension>`, the first extension that
   * `@react-router/dev` tries that has a file.
   */
  private routeConfig(): string | undefined {
    const { root } = this.project.data;
    const config = [...this.files].find(
      (file) =>
        posix.dirname(file) === posix.normalize(root) &&
        REACT_ROUTER_CONFIG.test(posix.basename(file)),
    );
    const manifest = isRecord(this.manifest) ? this.manifest : {};
    const declared = ['dependencies', 'devDependencies'].some(
      (field) =>
        isRecord(manifest[field]) &&
        Object.hasOwn(manifest[field], '@react-router/dev'),
    );
    if (config === undefined && !declared) return undefined;
    const text =
      config === undefined
        ? undefined
        : ts.sys.readFile(join(workspaceRoot, config));
    const appDirectory =
      (text === undefined ? undefined : appDirectoryIn(text)) ?? 'app';
    return ROUTE_CONFIG_EXTENSIONS.map((extension) =>
      posix.join(root, appDirectory, `routes${extension}`),
    ).find((file) => this.files.has(file));
  }

  /**
   * The shipped entries that the build names, or none when a script that the
   * manifest names maps to no source file of the project.
   */
  private entries(options: Record<string, unknown>): string[] | undefined {
    const { root } = this.project.data;
    const built = [
      ...buildOptionPaths(options, 'main', root),
      ...buildOptionPaths(options, 'additionalEntryPoints', root),
    ].filter((file) => this.files.has(file));
    const manifest = isRecord(this.manifest) ? this.manifest : {};
    const named = [
      ...exportTargets(manifest['exports']),
      ...exportTargets(manifest['imports']),
      ...exportTargets(manifest['main']),
      ...exportTargets(manifest['module']),
      ...exportTargets(manifest['bin']),
    ]
      .map((target) => posix.join(this.project.data.root, target))
      .filter((file) => SCRIPT.test(file) && !/\.d\.[cm]?ts$/.test(file));
    const sources = named.map((file) => this.sourceFile(file));
    if (sources.some((source) => source === undefined)) return undefined;
    const entries = [
      ...built,
      ...sources.filter((source) => source !== undefined),
    ];
    return entries.length > 0 ? entries : undefined;
  }

  /** The source file of the project that tsc writes `file` from, or `file` itself when it is one. */
  private sourceFile(file: string): string | undefined {
    if (this.files.has(file)) return file;
    return builtFrom(file, this.tsconfigs, (candidate) =>
      this.files.has(candidate),
    );
  }

  /** The files that `from` and their imports reach, transitively. */
  private closure(from: Iterable<string>): Set<string> {
    const reached = new Set(from);
    for (const file of reached) {
      for (const target of this.importedFiles(file)) reached.add(target);
    }
    return reached;
  }

  /** The files of the project that `file` imports. */
  private importedFiles(file: string): string[] {
    const module = this.imports.read(file);
    // A type-only import counts too: whether a module ships errs toward yes.
    const resolutions = module ? [...module.loads, ...module.types] : [];
    return resolutions.flatMap((resolution) =>
      resolution.kind === 'files' && resolution.project === this.project.name
        ? resolution.files
        : [],
    );
  }

  /**
   * Whether `file` loads modules of the project that the walk cannot name: by
   * a pattern, as a file that is no module, by a variable at run time, through
   * a relative path or a `#x` that leads to no file (a folder URL), or through
   * a tsconfig `paths` alias.
   */
  private loadsUnnamed(file: string): boolean {
    const module = this.imports.read(file);
    if (!module) return false;
    return (
      module.blind ||
      module.loadsAtRunTime ||
      module.loads.some(
        (resolution) =>
          resolution.kind === 'unknown' &&
          (resolution.bare === undefined
            ? resolution.project === undefined ||
              resolution.project === this.project.name
            : this.imports.isAlias(
                this.project.name,
                resolution.bare,
                this.tsconfigs,
              )),
      )
    );
  }
}
