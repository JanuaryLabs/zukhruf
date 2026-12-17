import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, posix } from 'node:path';

import {
  type FileData,
  type ProjectFileMap,
  type ProjectGraph,
  type ProjectGraphProjectNode,
  workspaceRoot,
} from '@nx/devkit';
import * as ts from 'typescript';

import { isRecord } from '../unknown-values.ts';
import { workspacePackageName } from '../workspace/cached-project-graph.ts';
import { readJson } from '../workspace/project-manifest.ts';
import {
  buildOptionPaths,
  builtFrom,
  matchesPathsKey,
  projectCompilerOptions,
  rootCompilerOptions,
} from './built-sources.ts';
import { subpathTargets } from './package-exports.ts';

/** A JavaScript or TypeScript module: a walk reads its imports. */
export const SCRIPT = /\.[cm]?[jt]sx?$/;

/**
 * Files that import no module: a walk neither reads them nor follows the
 * projects that Nx's file data names for them, as a package.json's declared
 * packages.
 */
const INERT =
  /\.(?:json|css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|txt|md|wasm)$/;

/** Loads that a bundler resolves from a pattern, not from one specifier: a template URL with a `${…}` in it is one. */
const PATTERN_LOADS = [
  /\bimport\.meta\.glob\s*\(/,
  /\bnew\s+URL\s*\(\s*`[^`]*\$\{[^`]*`\s*,\s*import\.meta\.url/,
  /\brequire\.context\s*\(/,
];

/**
 * A URL that names one module beside the file, `new URL('./worker.js',
 * import.meta.url)`: a bundler emits that file, as a worker or an asset.
 */
const URL_LITERAL =
  /\bnew\s+URL\s*\(\s*(?:'([^'\n\\]*)'|"([^"\n\\]*)"|`([^`$\\]*)`)\s*,\s*import\.meta\.url/g;

/** A string literal as the whole first argument of an `import()`. */
const LITERAL_ARGUMENT = /^\s*(?:'[^'\n\\]*'|"[^"\n\\]*")\s*[,)]/;

/**
 * A variable or a property as the whole first argument of an `import()`:
 * Vite, Rollup and esbuild leave it to the run time and bundle nothing for it.
 */
const VARIABLE_ARGUMENT = /^\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*[,)]/;

/** The text after each `import(` of `text`. */
function dynamicImportArguments(text: string): string[] {
  return [...text.matchAll(/\bimport\s*\(/g)].map((call) =>
    text.slice(call.index + call[0].length),
  );
}

/** The extensions a bundler tries, in its order, after the path itself. */
const EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
];

/** The TypeScript sources a `.js` name stands for. */
const SOURCES_OF: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

/**
 * Whether `text` loads a module that no one specifier names: a pattern
 * (`import.meta.glob`, a template `new URL(…, import.meta.url)` with a
 * `${…}`, `require.context`) or an `import()` of anything but one string
 * literal, a variable or a property, which vite and esbuild bundle as a glob
 * when it is a template or a concatenation.
 */
function loadsByPattern(text: string): boolean {
  return (
    PATTERN_LOADS.some((pattern) => pattern.test(text)) ||
    dynamicImportArguments(text).some(
      (rest) => !LITERAL_ARGUMENT.test(rest) && !VARIABLE_ARGUMENT.test(rest),
    )
  );
}

/** The modules that `text` names with a literal `new URL(…, import.meta.url)`. */
function urlSpecifiers(text: string): string[] {
  return [...text.matchAll(URL_LITERAL)].map(
    ([, single, double, template]) => single ?? double ?? template ?? '',
  );
}

/** The codes of a read whose path names no file: none there, or a folder on the way or at the end. */
const NO_FILE = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

/**
 * The text of a workspace file, or `undefined` when no file is at the path:
 * the file map names a file that is gone, or the walk tries a path on disk.
 */
function readSource(file: string): string | undefined {
  try {
    return readFileSync(join(workspaceRoot, file), 'utf8');
  } catch (error) {
    if (isRecord(error) && NO_FILE.has(String(error['code']))) {
      return undefined;
    }
    throw error;
  }
}

/** The npm name of a bare specifier: `@scope/name` or `name`. */
function packageNameOf(specifier: string): string {
  const parts = specifier.split('/');
  return (
    specifier.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1)
  ).join('/');
}

/** `path` with the minimatch metacharacters escaped, so the glob matches that path only. */
export function literalGlob(path: string): string {
  return path.replaceAll(/[*?[\]{}()!+@#\\]/g, String.raw`\$&`);
}

/** What one specifier of a file leads to. */
export type Resolution =
  /** Files the bundle loads, and the workspace project that holds them. */
  | {
      readonly kind: 'files';
      readonly files: string[];
      readonly project?: string | undefined;
    }
  /** A workspace package whose subpath maps to no source file: all of it counts. */
  | { readonly kind: 'project'; readonly project: string }
  /** An npm package or a Node builtin: Nx counts it from the file's own data. */
  | { readonly kind: 'outside' }
  /**
   * A specifier the walk cannot follow. `bare` is the specifier when it is a
   * bare name that no npm package, builtin or workspace package has: a
   * tsconfig `paths` alias, or a virtual module that a bundler plugin makes.
   */
  | {
      readonly kind: 'unknown';
      readonly project?: string | undefined;
      readonly bare?: string;
    };

/** One module of the workspace and what each of its specifiers leads to. */
export interface ModuleRead {
  /** The project that holds the module. */
  readonly project: string;
  /** Nx's data of the file, or none for a module on disk that the file map lacks. */
  readonly data: FileData | undefined;
  /** It loads a module that no specifier names, or it cannot be read as a module. */
  readonly blind: boolean;
  /**
   * It imports a module that a variable or a property names (`import(href)`).
   * A bundler bundles nothing for it, but at run time it may load any file
   * that ships beside it.
   */
  readonly loadsAtRunTime: boolean;
  /** What each import that a bundle keeps leads to. */
  readonly loads: readonly Resolution[];
  /** What each `import type` and `export type` leads to. No bundle keeps such an import. */
  readonly types: readonly Resolution[];
  /** The npm packages that the module imports only as types. */
  readonly typeOnly: ReadonlySet<string>;
}

/**
 * Whether the declaration is `import type` or `export type`, which every
 * compiler setting erases. `import { type A } from 'x'` is a load: under
 * `verbatimModuleSyntax`, TypeScript, esbuild and Vite keep it as `import 'x'`.
 */
function declaresTypesOnly(
  statement: ts.ImportDeclaration | ts.ExportDeclaration,
): boolean {
  if (ts.isExportDeclaration(statement)) return statement.isTypeOnly;
  return statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
}

/**
 * `specifiers` (every specifier of `text`, once per import) split into the
 * imports that bring in types only, which no bundle keeps, and the loads:
 * every other import (a value binding, a side effect, `export … from`,
 * `import()`, `require()`, `import x = require()`).
 */
function splitTypeImports(
  file: string,
  text: string,
  specifiers: readonly string[],
): { readonly types: string[]; readonly loads: string[] } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const loads = [...specifiers];
  const types: string[] = [];
  for (const statement of source.statements) {
    if (
      (ts.isImportDeclaration(statement) ||
        ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      declaresTypesOnly(statement)
    ) {
      const index = loads.indexOf(statement.moduleSpecifier.text);
      if (index !== -1) types.push(...loads.splice(index, 1));
    }
  }
  return { types, loads };
}

/**
 * The imports of the workspace's modules, as a bundler resolves them. It reads
 * each module's imports with `ts.preProcessFile`: static, type-only,
 * `export … from`, side-effect, a literal `import()` and `require()`. A
 * relative import leads to the file the bundler finds in Nx's file map, or on
 * disk when the map lacks it, as it lacks a generated, gitignored module; a
 * workspace package's name and subpath through its `exports` (or `main` and
 * `module`), under every condition; a `#x` through the importing package's
 * `imports`.
 */
export class ModuleImports {
  private readonly files = new Map<
    string,
    { readonly project: string; readonly data: FileData }
  >();
  /**
   * The modules on disk that the file map lacks, such as a generated,
   * gitignored client, with the project whose folder holds each and its text.
   */
  private readonly unmapped = new Map<
    string,
    { readonly project: string; readonly text: string }
  >();
  private readonly reads = new Map<string, ModuleRead>();
  /** The compiler options of each project root's tsconfigs, read once. */
  private readonly tsconfigs = new Map<string, readonly ts.CompilerOptions[]>();
  private readonly packages = new Map<string, ProjectGraphProjectNode>();
  private readonly npm: ReadonlySet<string>;
  private readonly graph: ProjectGraph;

  /** The build targets whose options name the entries; the first a project has counts. */
  private readonly buildTargets: readonly string[];
  /** The options of the workspace root tsconfig that Nx resolves aliases through. */
  private readonly workspaceOptions: readonly ts.CompilerOptions[];

  constructor(
    graph: ProjectGraph,
    fileMap: ProjectFileMap,
    buildTargets: readonly string[] = ['build'],
  ) {
    this.graph = graph;
    this.buildTargets = buildTargets;
    const workspace = rootCompilerOptions();
    this.workspaceOptions = workspace ? [workspace] : [];
    for (const [project, files] of Object.entries(fileMap)) {
      for (const data of files) this.files.set(data.file, { project, data });
    }
    for (const node of Object.values(graph.nodes)) {
      const name = workspacePackageName(node);
      if (name !== undefined) this.packages.set(name, node);
    }
    this.npm = new Set(
      Object.values(graph.externalNodes ?? {}).map(
        ({ data }) => data.packageName,
      ),
    );
  }

  /** The module at `file` and its resolved specifiers, or none for a file outside every project or one that imports nothing. */
  read(file: string): ModuleRead | undefined {
    const known = this.reads.get(file);
    if (known) return known;
    // A module on disk joins the map once an import resolves to it, so a miss is not kept.
    const module = this.parse(file);
    if (module) this.reads.set(file, module);
    return module;
  }

  /** Nx's data of a file of the file map. */
  fileData(file: string): FileData | undefined {
    return this.files.get(file)?.data;
  }

  private parse(file: string): ModuleRead | undefined {
    const mapped = this.files.get(file);
    const unmapped = this.unmapped.get(file);
    const project = mapped?.project ?? unmapped?.project;
    if (project === undefined || INERT.test(file)) return undefined;
    const script = SCRIPT.test(file);
    const text = script ? (unmapped?.text ?? readSource(file)) : '';
    const blind = !script || text === undefined || loadsByPattern(text);
    const loadsAtRunTime =
      text !== undefined &&
      dynamicImportArguments(text).some((rest) => VARIABLE_ARGUMENT.test(rest));
    const specifiers = script
      ? [
          ...ts
            .preProcessFile(text ?? '', true, true)
            .importedFiles.map(({ fileName }) => fileName),
          ...urlSpecifiers(text ?? ''),
        ]
      : [];
    const { types, loads } =
      text === undefined
        ? { types: [], loads: specifiers }
        : splitTypeImports(file, text, specifiers);
    const resolve = (specifier: string) =>
      this.resolve(file, project, specifier);
    return {
      project,
      data: mapped?.data,
      blind,
      loadsAtRunTime,
      loads: loads.map(resolve),
      types: types.map(resolve),
      typeOnly: new Set(types.map(packageNameOf)).difference(
        new Set(loads.map(packageNameOf)),
      ),
    };
  }

  private resolve(file: string, project: string, raw: string): Resolution {
    // A query (`?worker`, `?url`) names the same file to vite.
    const specifier = raw.replace(/(?<=.)\?.*$/, '');
    if (specifier.startsWith('.')) return this.relative(file, specifier);
    if (specifier.startsWith('#')) {
      const files = this.mapped(project, 'imports', specifier);
      return files.length > 0
        ? { kind: 'files', files, project }
        : { kind: 'unknown' };
    }
    if (isBuiltin(specifier)) return { kind: 'outside' };
    if (specifier.startsWith('/') || specifier.includes(':')) {
      return { kind: 'unknown' };
    }
    const name = packageNameOf(specifier);
    const node = this.packages.get(name);
    if (!node) {
      return this.npm.has(name)
        ? { kind: 'outside' }
        : { kind: 'unknown', bare: specifier };
    }
    const rest = specifier.slice(name.length);
    const files = this.mapped(node.name, 'exports', rest ? `.${rest}` : '.');
    return files.length > 0
      ? { kind: 'files', files, project: node.name }
      : { kind: 'project', project: node.name };
  }

  /**
   * The file the bundler finds for a relative specifier: in the file map, else
   * on disk, as a generated, gitignored module that the map lacks. Without
   * one, the project whose folder holds the path.
   */
  private relative(file: string, specifier: string): Resolution {
    const base = posix.normalize(posix.join(posix.dirname(file), specifier));
    const extension = posix.extname(base);
    const candidates = [
      base,
      ...(SOURCES_OF[extension] ?? []).map(
        (source) => base.slice(0, -extension.length) + source,
      ),
      ...EXTENSIONS.map((added) => base + added),
      ...EXTENSIONS.map((added) => `${base}/index${added}`),
    ];
    const found = candidates.find((candidate) => this.files.has(candidate));
    if (found !== undefined) {
      return {
        kind: 'files',
        files: [found],
        project: this.files.get(found)?.project,
      };
    }
    const project = this.projectHolding(base);
    if (project === undefined || base.startsWith('../')) {
      return { kind: 'unknown', project };
    }
    // A built file (`../dist/cli.js`) leads to the source that its build writes it from.
    const source = builtFrom(
      base,
      this.compilerOptions(this.graph.nodes[project]?.data.root ?? '.'),
      (candidate) => this.files.has(candidate),
    );
    if (source !== undefined) {
      return { kind: 'files', files: [source], project };
    }
    for (const candidate of candidates) {
      const known = this.unmapped.get(candidate);
      const text = known ? known.text : readSource(candidate);
      if (text === undefined) continue;
      this.unmapped.set(candidate, { project, text });
      return { kind: 'files', files: [candidate], project };
    }
    return { kind: 'unknown', project };
  }

  /**
   * The source files of the workspace that `subpath` of `project`'s package
   * maps to: a target that is a source file, or a built one mapped back to
   * the source its build writes it from. The build target's `main` writes
   * the root (`.`) and an `additionalEntryPoints` entry of the same name
   * writes a subpath; else the `outDir` and `rootDir` of a tsconfig at the
   * project root map the target.
   */
  private mapped(
    project: string,
    field: 'exports' | 'imports',
    subpath: string,
  ): string[] {
    const node = this.graph.nodes[project];
    const root = node?.data.root ?? '.';
    const manifest = readJson(join(workspaceRoot, root, 'package.json'));
    const target = this.buildTargets
      .map((name) => node?.data.targets?.[name])
      .find((found) => found !== undefined);
    const options: unknown = target?.options;
    const existing = (key: string) =>
      buildOptionPaths(options, key, root).filter((path) =>
        this.files.has(path),
      );
    const main = existing('main');
    const additional = existing('additionalEntryPoints');
    const stem = (path: string) =>
      posix.basename(path).replace(/(?:\.d)?\.[cm]?[jt]sx?$/, '');
    return subpathTargets(manifest, field, subpath).flatMap((built) => {
      const file = posix.join(root, built);
      if (this.files.has(file)) return [file];
      const named =
        field === 'exports' && subpath === '.'
          ? main
          : additional.filter((entry) => stem(entry) === stem(file));
      if (named.length > 0) return named;
      const source = builtFrom(file, this.compilerOptions(root), (candidate) =>
        this.files.has(candidate),
      );
      return source === undefined ? [] : [source];
    });
  }

  /** The compiler options of the tsconfigs at the project root `root`, read once. */
  private compilerOptions(root: string): readonly ts.CompilerOptions[] {
    let tsconfigs = this.tsconfigs.get(root);
    if (!tsconfigs) {
      tsconfigs = projectCompilerOptions(root);
      this.tsconfigs.set(root, tsconfigs);
    }
    return tsconfigs;
  }

  /**
   * Whether a `paths` key matches the bare `specifier`: of a tsconfig at
   * `project`'s root, of the workspace root's tsconfig that Nx resolves
   * aliases through, or of `more`. Nx resolves such an alias to a project; a
   * bare name that no key matches gives Nx's file data no dependency.
   */
  isAlias(
    project: string,
    specifier: string,
    more: readonly ts.CompilerOptions[] = [],
  ): boolean {
    const root = this.graph.nodes[project]?.data.root ?? '.';
    return [...this.compilerOptions(root), ...this.workspaceOptions, ...more]
      .flatMap(({ paths }) => (paths ? Object.keys(paths) : []))
      .some((key) => matchesPathsKey(specifier, key));
  }

  /** The project whose folder is the deepest one to hold `path`. */
  private projectHolding(path: string): string | undefined {
    let holder: ProjectGraphProjectNode | undefined;
    for (const node of Object.values(this.graph.nodes)) {
      const { root } = node.data;
      const holds = root === '.' || root === '' || path.startsWith(`${root}/`);
      if (holds && root.length >= (holder?.data.root.length ?? -1)) {
        holder = node;
      }
    }
    return holder?.name;
  }
}
