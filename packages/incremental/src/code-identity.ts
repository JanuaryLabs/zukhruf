import { readFile, realpath } from 'node:fs/promises';
import { findPackageJSON, isBuiltin } from 'node:module';
import { basename, dirname, extname, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Visitor, parseSync } from 'oxc-parser';
import { ResolverFactory } from 'oxc-resolver';

import { fileFingerprint, posixPath } from './fingerprint.ts';
import { hasCode, isRecord } from './guards.ts';
import type { RelativePath } from './stage.ts';
import type { Reason } from './status.ts';

export type UntrackedCode = Extract<
  Reason,
  { readonly kind: 'untracked-code' }
>;

/** What the code of a stage is, as plan compares it with the lock. */
export type CodeIdentity = {
  /** Each own module by its path relative to the root, with its sha256. */
  readonly modules: ReadonlyMap<RelativePath, string>;
  /** Each package by name, with its version; several installed versions are joined by ", ". */
  readonly packages: ReadonlyMap<string, string>;
  readonly untracked: readonly UntrackedCode[];
};

// The extensions whose imports Node follows; any other module (JSON, an
// addon, WebAssembly) is hashed and has no imports.
const parsed = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']);

// A resolver for one plan: oxc-resolver caches what it read of the disk, so
// a later plan makes its own and sees files that changed since. It resolves
// as Node's ESM loader does: the process's conditions with Node's own, a
// relative specifier with its extension, and the legacy main of a package
// without exports, which looks up index files.
export function codeResolver(conditions: readonly string[]): ResolverFactory {
  return new ResolverFactory({
    conditionNames: [...conditions, 'node', 'import', 'module-sync'],
    mainFields: ['main'],
    extensions: ['.js', '.json', '.node'],
    fullySpecified: true,
    builtinModules: true,
  });
}

/** The code identity of a stage's entry modules: their static import closure. */
export async function codeIdentity(
  root: string,
  resolver: ResolverFactory,
  entries: readonly URL[],
): Promise<CodeIdentity> {
  const modules = new Map<RelativePath, string>();
  const versions = new Map<string, Set<string>>();
  const walkedPackages = new Set<string>();
  const untracked: UntrackedCode[] = [];
  const shown = (file: string): string => posixPath(relative(root, file));

  const queue: string[] = [];
  for (const entry of entries) {
    if (entry.protocol !== 'file:') {
      untracked.push(untrackedCode(entry.href, entry.href, 'not-a-file'));
      continue;
    }
    queue.push(fileURLToPath(entry));
  }

  const seen = new Set<string>();
  for (const listed of queue) {
    let file: string;
    try {
      file = await realpath(listed);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      untracked.push(untrackedCode(listed, listed, 'unresolved'));
      continue;
    }
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.split(/[/\\]/).includes('node_modules')) {
      await walkPackage(await packageOf(file), versions, walkedPackages);
      continue;
    }
    modules.set(shown(file), await fileFingerprint(file));
    if (!parsed.has(extname(file))) continue;
    const loads = await loadsOf(file);
    if (loads.kind === 'commonjs') {
      untracked.push({
        kind: 'untracked-code',
        module: shown(file),
        why: 'commonjs',
      });
      continue;
    }
    for (const request of loads.requests) {
      if (request.kind !== 'static') {
        untracked.push(untrackedCode(shown(file), request.text, request.kind));
        continue;
      }
      const resolved = resolve(resolver, file, request.specifier);
      if (resolved.kind === 'file') queue.push(resolved.path);
      else if (resolved.kind !== 'builtin')
        untracked.push(
          untrackedCode(shown(file), request.specifier, resolved.kind),
        );
    }
  }

  return {
    modules,
    packages: new Map(
      [...versions].map(([name, installed]) => [
        name,
        [...installed].sort().join(', '),
      ]),
    ),
    untracked,
  };
}

type UntrackedRequest = Extract<UntrackedCode, { readonly specifier: string }>;

function untrackedCode(
  module: string,
  specifier: string,
  why: UntrackedRequest['why'],
): UntrackedCode {
  return { kind: 'untracked-code', module, specifier, why };
}

type Request =
  | { readonly kind: 'static'; readonly specifier: string }
  | { readonly kind: 'dynamic' | 'require'; readonly text: string };

// What a module loads, as Node runs it. A CommonJS module loads through
// require(), which the package does not follow, so it is not read further.
type Loads =
  | { readonly kind: 'commonjs' }
  | { readonly kind: 'esm'; readonly requests: readonly Request[] };

// The modules that an ES module loads: each static import and re-export that
// is not `import type` or `export type`, which Node erases, and each import()
// of a string literal. An import() of any other expression cannot be known,
// nor can a call of require, of createRequire or of a member named require.
async function loadsOf(file: string): Promise<Loads> {
  const source = await readFile(file, 'utf8');
  const { module, program, errors } = parseSync(file, source);
  if (errors.length > 0)
    throw new SyntaxError(
      `The code module ${file} does not parse: ${errors[0]!.message}`,
    );
  if (await isCommonJs(file, module.hasModuleSyntax))
    return { kind: 'commonjs' };
  const erased = (start: number): boolean =>
    /^(?:import|export)\s+type\b/.test(source.slice(start));
  const requests: Request[] = [];
  for (const declaration of module.staticImports)
    if (!erased(declaration.start))
      requests.push({
        kind: 'static',
        specifier: declaration.moduleRequest.value,
      });
  for (const declaration of module.staticExports)
    for (const entry of declaration.entries)
      if (entry.moduleRequest !== null && !erased(declaration.start))
        requests.push({ kind: 'static', specifier: entry.moduleRequest.value });
  for (const call of module.dynamicImports) {
    const text = source.slice(call.moduleRequest.start, call.moduleRequest.end);
    const literal = /^(['"])(.*)\1$/s.exec(text) ?? /^`([^`$\\]*)`$/.exec(text);
    requests.push(
      literal === null
        ? { kind: 'dynamic', text }
        : { kind: 'static', specifier: literal.at(-1)! },
    );
  }
  new Visitor({
    CallExpression(call) {
      const { callee } = call;
      const requires =
        callee.type === 'Identifier'
          ? callee.name === 'require' || callee.name === 'createRequire'
          : callee.type === 'MemberExpression' &&
            !callee.computed &&
            callee.property.name === 'require';
      if (requires)
        requests.push({
          kind: 'require',
          text: source.slice(call.start, call.end),
        });
    },
  }).visit(program);
  return { kind: 'esm', requests };
}

// Node's rule for the module type: .cjs and .cts are CommonJS, .mjs and .mts
// are ES modules, and any other file takes the "type" of its nearest
// package.json; with no "type", a file with import or export syntax is an
// ES module (Node's syntax detection).
async function isCommonJs(
  file: string,
  hasModuleSyntax: boolean,
): Promise<boolean> {
  const extension = extname(file);
  if (extension === '.cjs' || extension === '.cts') return true;
  if (extension === '.mjs' || extension === '.mts') return false;
  // With no package.json above the file, Node 26.14's findPackageJSON gives
  // the file's own path, not undefined as its documentation says.
  const manifestPath = findPackageJSON(pathToFileURL(file));
  const manifest: unknown =
    manifestPath === undefined || basename(manifestPath) !== 'package.json'
      ? undefined
      : JSON.parse(await readFile(manifestPath, 'utf8'));
  const type = isRecord(manifest) ? manifest.type : undefined;
  if (type === 'module') return false;
  if (type === 'commonjs') return true;
  return !hasModuleSyntax;
}

type Resolved =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'builtin' }
  | { readonly kind: 'unresolved' }
  | { readonly kind: 'not-a-file' };

function resolve(
  resolver: ResolverFactory,
  parent: string,
  specifier: string,
): Resolved {
  if (isBuiltin(specifier)) return { kind: 'builtin' };
  if (URL.canParse(specifier)) {
    const url = new URL(specifier);
    return url.protocol === 'file:'
      ? { kind: 'file', path: fileURLToPath(url) }
      : { kind: 'not-a-file' };
  }
  const result = resolver.sync(dirname(parent), specifier);
  if (result.builtin !== undefined) return { kind: 'builtin' };
  return result.path === undefined
    ? { kind: 'unresolved' }
    : { kind: 'file', path: result.path };
}

type InstalledPackage = {
  readonly manifestPath: string;
  readonly name: string;
  readonly version: string;
  readonly dependencies: readonly string[];
};

// The package that holds a module: the nearest package.json with a name and
// a version, past the nameless ones that mark a folder's module type.
async function packageOf(file: string): Promise<InstalledPackage> {
  let manifestPath = findPackageJSON(pathToFileURL(file));
  while (manifestPath !== undefined) {
    const found = await installedAt(manifestPath);
    if (found !== undefined) return found;
    manifestPath = findPackageJSON('..', pathToFileURL(manifestPath));
  }
  throw new Error(`No package.json with a name and a version holds ${file}`);
}

async function installedAt(
  manifestPath: string,
): Promise<InstalledPackage | undefined> {
  const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!isRecord(manifest)) return undefined;
  const { name, version, dependencies } = manifest;
  if (typeof name !== 'string' || typeof version !== 'string') return undefined;
  return {
    manifestPath,
    name,
    version,
    dependencies: isRecord(dependencies) ? Object.keys(dependencies) : [],
  };
}

// Records the package and every package under it in the installed tree:
// each entry of `dependencies`, found from the folder of the package that
// declares it, as Node finds it. A dependency that is not installed is code
// that never runs, so it is left out.
async function walkPackage(
  start: InstalledPackage,
  versions: Map<string, Set<string>>,
  walked: Set<string>,
): Promise<void> {
  const queue = [start];
  for (const installed of queue) {
    if (walked.has(installed.manifestPath)) continue;
    walked.add(installed.manifestPath);
    const known = versions.get(installed.name) ?? new Set<string>();
    known.add(installed.version);
    versions.set(installed.name, known);
    for (const dependency of installed.dependencies) {
      const manifestPath = dependencyManifest(
        dependency,
        installed.manifestPath,
      );
      if (manifestPath === undefined) continue;
      const found = await installedAt(manifestPath);
      if (found !== undefined) queue.push(found);
    }
  }
}

function dependencyManifest(
  name: string,
  declaredIn: string,
): string | undefined {
  try {
    return findPackageJSON(name, pathToFileURL(declaredIn));
  } catch (error) {
    if (hasCode(error, 'ERR_MODULE_NOT_FOUND')) return undefined;
    throw error;
  }
}
