import { posix } from 'node:path';

import type {
  FileData,
  ProjectFileMap,
  ProjectGraph,
  ProjectGraphProjectNode,
} from '@nx/devkit';

import { reachableProjects } from '../workspace/cached-project-graph.ts';
import type { FileMapReader } from '../workspace/nx-file-map.ts';
import { type ModuleImports, SCRIPT, literalGlob } from './module-imports.ts';

export interface BundleReachOptions {
  /** The `ignoredFiles` that Nx's check gets, as workspace-relative globs. */
  readonly ignoredFiles: readonly string[];
  /** The `buildTargets` that Nx's check gets; Nx picks the first the app has. */
  readonly buildTargets?: readonly string[] | undefined;
}

/** The files of one project that Nx's dependency-checks reads. */
export type CheckedFiles = (node: ProjectGraphProjectNode) => FileData[];

/**
 * The files that Nx's dependency-checks reads of each project it walks for
 * `project`: the inputs of the build target that `project` has (all files of
 * a walked project without it), less `ignoredFiles`. Nx's check reads nothing
 * for a project without a build target, so there are none.
 */
export function checkedFiles(
  fileMap: ProjectFileMap,
  project: ProjectGraphProjectNode,
  { ignoredFiles, buildTargets = ['build'] }: BundleReachOptions,
  nx: FileMapReader,
): CheckedFiles | undefined {
  const target = buildTargets.find((name) => project.data.targets?.[name]);
  if (target === undefined) return undefined;
  const nxJson = nx.readNxJsonFromDisk();
  return (node) =>
    nx.filterUsingGlobPatterns(node.data.root, fileMap[node.name] ?? [], [
      ...(node.data.targets?.[target]
        ? nx.getTargetInputs(nxJson, node, target).selfInputs
        : ['{projectRoot}/**/*']),
      ...ignoredFiles.map((glob) => `!${glob}`),
    ]);
}

/**
 * The modules that a bundled app's bundle loads, followed import by import
 * from the app's shipped files, and the files of the projects it inlines that
 * the bundle never loads.
 *
 * The walk starts at the app's files that Nx's dependency-checks reads (its
 * build inputs, less `ignoredFiles`). It reads each module's imports with
 * `ts.preProcessFile`: static, type-only, `export … from`, side-effect, a
 * literal `import()` and `require()`. A relative import leads to the file the
 * bundler finds in Nx's file map, or on disk when the map lacks it, as it
 * lacks a generated, gitignored module; a workspace package's name and subpath
 * through its `exports` (or `main` and `module`), under every condition; a
 * `#x` through the importing package's `imports`.
 *
 * When the walk cannot follow something, a whole project counts, as it does
 * in Nx's own check: a subpath with no source file, a `#x` or a relative path
 * that leads to no file, a bare specifier that is no npm package, builtin or
 * workspace package (a tsconfig `paths` alias), a load by pattern, a file the
 * walk cannot read, and a workspace project that Nx's file data names for a
 * module and no followed import accounts for. Every fallback counts more
 * files, never fewer: a manifest that misses a package fails when the app is
 * deployed.
 */
export class BundleReach {
  /**
   * The files of the projects Nx's check walks that the bundle never loads,
   * as workspace-relative `ignoredFiles` globs. A folder whose files are all
   * unloaded is one `folder/**` glob.
   */
  readonly unloaded: readonly string[];
  /**
   * The npm packages that every module the bundle loads imports only as a
   * type. A bundle holds no type-only import, so the app does not declare them.
   */
  readonly typeOnly: readonly string[];

  constructor(
    graph: ProjectGraph,
    fileMap: ProjectFileMap,
    app: ProjectGraphProjectNode,
    options: BundleReachOptions,
    nx: FileMapReader,
    imports: ModuleImports,
  ) {
    const counted = checkedFiles(fileMap, app, options, nx);
    // Nx's check reads nothing for an app without a build target.
    if (counted === undefined) {
      this.unloaded = [];
      this.typeOnly = [];
      return;
    }
    const reached = new ModuleWalk(graph, imports, counted, nx).from(app);
    this.unloaded = unloadedGlobs(graph, fileMap, app, counted, reached);
    this.typeOnly = importedAsTypes(graph, imports, reached, nx);
  }
}

/**
 * The npm packages that the files in `reached` import, by Nx's file data, only
 * as types. A package that one of them loads, or that a file Nx counts but the
 * walk cannot read as a module imports, is a load.
 */
function importedAsTypes(
  graph: ProjectGraph,
  imports: ModuleImports,
  reached: ReadonlySet<string>,
  nx: FileMapReader,
): string[] {
  // Nx reads no project's own package.json, which declares packages and loads none.
  const manifests = new Set(
    Object.values(graph.nodes).map(({ data }) =>
      posix.join(data.root, 'package.json'),
    ),
  );
  const types = new Set<string>();
  const loads = new Set<string>();
  for (const file of reached) {
    if (manifests.has(file)) continue;
    const typeOnly = imports.read(file)?.typeOnly ?? new Set();
    for (const dependency of imports.fileData(file)?.deps ?? []) {
      const npm = graph.externalNodes?.[nx.fileDataDepTarget(dependency)];
      if (!npm) continue;
      const name = npm.data.packageName;
      (typeOnly.has(name) ? types : loads).add(name);
    }
  }
  return [...types.difference(loads)].toSorted();
}

/** The breadth-first walk over the module graph, from an app's counted files. */
class ModuleWalk {
  private readonly reached = new Set<string>();
  private readonly whole = new Set<string>();
  private readonly queue: string[] = [];
  private readonly graph: ProjectGraph;
  private readonly imports: ModuleImports;
  private readonly counted: CheckedFiles;
  private readonly nx: FileMapReader;

  constructor(
    graph: ProjectGraph,
    imports: ModuleImports,
    counted: CheckedFiles,
    nx: FileMapReader,
  ) {
    this.graph = graph;
    this.imports = imports;
    this.counted = counted;
    this.nx = nx;
  }

  /** Every file of the file map that the bundle of `app` loads. */
  from(app: ProjectGraphProjectNode): ReadonlySet<string> {
    for (const { file } of this.counted(app)) this.reach(file);
    for (
      let file = this.queue.shift();
      file !== undefined;
      file = this.queue.shift()
    ) {
      this.read(file);
    }
    return this.reached;
  }

  private reach(file: string): void {
    if (this.reached.has(file)) return;
    this.reached.add(file);
    this.queue.push(file);
  }

  private reachWhole(name: string): void {
    const node = this.graph.nodes[name];
    if (!node || this.whole.has(name)) return;
    this.whole.add(name);
    for (const { file } of this.counted(node)) this.reach(file);
  }

  private read(file: string): void {
    const module = this.imports.read(file);
    if (!module) return;
    const { project } = module;
    const accounted = new Set([project]);
    let { blind } = module;
    // A bundle keeps no type-only import, but the project it names is accounted for.
    for (const resolution of module.types) {
      if (resolution.kind !== 'outside' && resolution.project !== undefined) {
        accounted.add(resolution.project);
      }
    }
    for (const resolution of module.loads) {
      if (resolution.kind === 'outside') continue;
      if (resolution.project !== undefined) accounted.add(resolution.project);
      if (resolution.kind === 'files') {
        for (const target of resolution.files) this.reach(target);
      } else if (resolution.kind === 'project') {
        this.reachWhole(resolution.project);
      } else if (
        resolution.bare !== undefined &&
        !this.imports.isAlias(project, resolution.bare)
      ) {
        // A bundler alias or a plugin's virtual module: it may name any file
        // of the project, and Nx's file data has no dependency from it.
        this.reachWhole(project);
      } else {
        blind = true;
        if (resolution.project !== undefined) {
          this.reachWhole(resolution.project);
        }
      }
    }
    if (blind) this.reachWhole(project);
    for (const dependency of module.data?.deps ?? []) {
      const target = this.nx.fileDataDepTarget(dependency);
      if (blind || !accounted.has(target)) this.reachWhole(target);
    }
  }
}

/**
 * The counted modules of the projects Nx's check walks for `app` that the
 * bundle never loads, as globs. A folder becomes one `folder/**` glob when no
 * file of the file map below it, of any project, counts or loads; a file that
 * loads, or a file that is no module and names a dependency, keeps its
 * folders out of a glob.
 */
function unloadedGlobs(
  graph: ProjectGraph,
  fileMap: ProjectFileMap,
  app: ProjectGraphProjectNode,
  counted: CheckedFiles,
  reached: ReadonlySet<string>,
): string[] {
  const walked = [...reachableProjects(graph, app, () => true).values()].filter(
    ({ name }) => name !== app.name,
  );
  const unloadable = new Set<string>();
  for (const { name } of walked) {
    for (const { file, deps } of fileMap[name] ?? []) {
      if (
        !reached.has(file) &&
        (SCRIPT.test(file) || deps === undefined || deps.length === 0)
      ) {
        unloadable.add(file);
      }
    }
  }
  const blocked = new Set<string>();
  for (const files of Object.values(fileMap)) {
    for (const { file } of files) {
      if (unloadable.has(file)) continue;
      for (
        let folder = posix.dirname(file);
        folder !== '.';
        folder = posix.dirname(folder)
      ) {
        blocked.add(folder);
      }
    }
  }
  const globs = new Set<string>();
  for (const node of walked) {
    for (const { file } of counted(node)) {
      if (reached.has(file) || !SCRIPT.test(file)) continue;
      let top: string | undefined;
      for (
        let folder = posix.dirname(file);
        folder !== '.' && !blocked.has(folder);
        folder = posix.dirname(folder)
      ) {
        top = folder;
      }
      globs.add(
        top === undefined ? literalGlob(file) : `${literalGlob(top)}/**`,
      );
    }
  }
  return [...globs].toSorted();
}
