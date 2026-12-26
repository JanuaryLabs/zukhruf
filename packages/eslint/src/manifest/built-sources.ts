import { readdirSync } from 'node:fs';
import { dirname, join, normalize, posix, relative, sep } from 'node:path';

import { type ProjectGraphProjectNode, workspaceRoot } from '@nx/devkit';
import * as ts from 'typescript';

import { isRecord, stringsAt } from '../unknown-values.ts';
import { containsPath } from '../workspace/contains-path.ts';

/** The sources that tsc writes each output extension from. */
const SOURCES_OF: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.mjs': ['.mts', '.mjs'],
  '.cjs': ['.cts', '.cjs'],
};

/** The extensions of the scripts that a build writes; tsc keeps JSX in a `.jsx` one. */
export const BUILT_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs'];

/**
 * The `tsconfig` as TypeScript reads it, `extends` followed (a path with or
 * without `.json`, or a package), with the files that `readDirectory` finds
 * for its `include`; none when the file cannot be read.
 */
function parsedTsconfig(
  tsconfig: string,
  readDirectory: ts.ParseConfigHost['readDirectory'],
): ts.ParsedCommandLine | undefined {
  const read: { config?: unknown; error?: ts.Diagnostic } = ts.readConfigFile(
    tsconfig,
    (path) => ts.sys.readFile(path),
  );
  if (read.error || !isRecord(read.config)) return undefined;
  const host: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    readDirectory,
    fileExists: (path) => ts.sys.fileExists(path),
    readFile: (path) => ts.sys.readFile(path),
  };
  return ts.parseJsonConfigFileContent(
    read.config,
    host,
    dirname(tsconfig),
    undefined,
    tsconfig,
  );
}

/** The compiler options of `tsconfig`, without a look for its files; none when the file cannot be read. */
function compilerOptions(tsconfig: string): ts.CompilerOptions | undefined {
  return parsedTsconfig(tsconfig, () => [])?.options;
}

/**
 * A project's tsconfigs, as absolute paths: each of `more` (workspace-relative
 * paths, such as a build target's `tsConfig`), and each `tsconfig*.json` at
 * the project root `root` (workspace-relative).
 */
function projectTsconfigs(root: string, more: readonly string[]): string[] {
  const folder = join(workspaceRoot, root);
  return [
    ...more.map((path) => join(workspaceRoot, path)),
    ...readdirSync(folder)
      .filter((name) => /^tsconfig.*\.json$/.test(name))
      .map((name) => join(folder, name)),
  ];
}

/** The compiler options of the tsconfigs that `projectTsconfigs` names. */
export function projectCompilerOptions(
  root: string,
  more: readonly string[] = [],
): ts.CompilerOptions[] {
  return projectTsconfigs(root, more).flatMap((tsconfig) => {
    const parsed = compilerOptions(tsconfig);
    return parsed ? [parsed] : [];
  });
}

/**
 * The compiler options of the workspace root's tsconfig that Nx resolves
 * `paths` aliases through: `tsconfig.base.json`, else `tsconfig.json`.
 */
export function rootCompilerOptions(): ts.CompilerOptions | undefined {
  return (
    compilerOptions(join(workspaceRoot, 'tsconfig.base.json')) ??
    compilerOptions(join(workspaceRoot, 'tsconfig.json'))
  );
}

/** The options of the first of `buildTargets` that `project` has. */
export function buildOptions(
  project: ProjectGraphProjectNode,
  buildTargets: readonly string[],
): unknown {
  return buildTargets
    .map((name) => project.data.targets?.[name])
    .find((target) => target !== undefined)?.options;
}

/**
 * The paths that the build target `options` give under `key` (one path, such
 * as `main` or `tsConfig`, or a list, such as `additionalEntryPoints`), with
 * Nx's tokens replaced, relative to the workspace.
 */
export function buildOptionPaths(
  options: unknown,
  key: string,
  root: string,
): string[] {
  const value = isRecord(options) ? options[key] : undefined;
  const paths = typeof value === 'string' ? [value] : stringsAt(options, key);
  return paths.map((path) => buildOptionPath(path, root));
}

/** A build option's `path` with Nx's `{projectRoot}` and `{workspaceRoot}` tokens replaced, relative to the workspace. */
function buildOptionPath(path: string, root: string): string {
  return posix.normalize(
    path
      .replaceAll('{projectRoot}', root)
      .replaceAll('{workspaceRoot}/', '')
      .replaceAll('{workspaceRoot}', '.'),
  );
}

/** Whether `specifier` matches a tsconfig `paths` key: the key itself, or its one `*` as any text. */
export function matchesPathsKey(specifier: string, key: string): boolean {
  const star = key.indexOf('*');
  if (star === -1) return specifier === key;
  return (
    specifier.length >= key.length - 1 &&
    specifier.startsWith(key.slice(0, star)) &&
    specifier.endsWith(key.slice(star + 1))
  );
}

/**
 * The source file that tsc writes the built `file` from, through the
 * `outDir` and `rootDir` of one of `tsconfigs`: the first candidate that
 * `exists` (workspace-relative paths).
 */
export function builtFrom(
  file: string,
  tsconfigs: readonly ts.CompilerOptions[],
  exists: (file: string) => boolean,
): string | undefined {
  const absolute = join(workspaceRoot, file);
  const extension = posix.extname(file);
  for (const { outDir, rootDir } of tsconfigs) {
    if (outDir === undefined || rootDir === undefined) continue;
    if (!containsPath(outDir, absolute)) continue;
    const inside = relative(outDir, absolute);
    const stem = relative(workspaceRoot, join(rootDir, inside))
      .split(sep)
      .join(posix.sep)
      .slice(0, -extension.length);
    const source = (SOURCES_OF[extension] ?? [])
      .map((candidate) => stem + candidate)
      .find(exists);
    if (source !== undefined) return source;
  }
  return undefined;
}

/**
 * The scripts that tsc writes from each source file of the project at `root`
 * (workspace-relative), by the source's absolute path. The tsconfigs of
 * `projectTsconfigs` decide, not the files of a build, so the answer is the
 * same before and after one. A tsconfig that leaves a source out, or writes
 * only declarations, writes no script from it.
 */
export function builtScripts(
  root: string,
  more: readonly string[],
): Map<string, string[]> {
  const scripts = new Map<string, string[]>();
  for (const tsconfig of projectTsconfigs(root, more)) {
    const parsed = parsedTsconfig(tsconfig, (...query) =>
      ts.sys.readDirectory(...query),
    );
    if (parsed === undefined || parsed.options.noEmit === true) continue;
    for (const file of parsed.fileNames) {
      const written = ts
        .getOutputFileNames(parsed, file, !ts.sys.useCaseSensitiveFileNames)
        .filter((output) => BUILT_EXTENSIONS.includes(posix.extname(output)));
      // TypeScript writes a path with `/` on Windows too.
      const source = normalize(file);
      scripts.set(source, [...(scripts.get(source) ?? []), ...written]);
    }
  }
  return scripts;
}
