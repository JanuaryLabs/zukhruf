import { readdirSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import * as ts from 'typescript';

import { isRecord, stringsAt } from '../unknown-values.ts';

/** The sources that tsc writes each output extension from. */
const SOURCES_OF: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.mjs': ['.mts', '.mjs'],
  '.cjs': ['.cts', '.cjs'],
};

/**
 * The compiler options of `tsconfig` as TypeScript reads them, `extends`
 * followed (a path with or without `.json`, or a package), with no file
 * list; none when the file cannot be read.
 */
function compilerOptions(tsconfig: string): ts.CompilerOptions | undefined {
  const read: { config?: unknown; error?: ts.Diagnostic } = ts.readConfigFile(
    tsconfig,
    (path) => ts.sys.readFile(path),
  );
  if (read.error || !isRecord(read.config)) return undefined;
  const host: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    readDirectory: () => [],
    fileExists: (path) => ts.sys.fileExists(path),
    readFile: (path) => ts.sys.readFile(path),
  };
  return ts.parseJsonConfigFileContent(
    read.config,
    host,
    dirname(tsconfig),
    undefined,
    tsconfig,
  ).options;
}

/**
 * The compiler options of a project's tsconfigs: each `tsconfig*.json` at
 * the project root `root` (workspace-relative), and each of `more`
 * (workspace-relative paths, such as a build target's `tsConfig`).
 */
export function projectCompilerOptions(
  root: string,
  more: readonly string[] = [],
): ts.CompilerOptions[] {
  const folder = join(workspaceRoot, root);
  return [
    ...more.map((path) => join(workspaceRoot, path)),
    ...readdirSync(folder)
      .filter((name) => /^tsconfig.*\.json$/.test(name))
      .map((name) => join(folder, name)),
  ].flatMap((tsconfig) => {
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
    const inside = relative(outDir, absolute);
    if (inside.startsWith('..')) continue;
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
