import { createHash, hash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { findPackageJSON, isBuiltin } from 'node:module';
import { basename, dirname, extname, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Visitor, parseSync } from 'oxc-parser';
import { ResolverFactory } from 'oxc-resolver';

import { isErrno, isMissingFileError } from '@zukhruf/fs';

import {
  type DiskName,
  entriesIn,
  linkText,
  realPath,
  requireText,
} from './disk-names.ts';
import {
  canonicalFingerprint,
  fileFingerprint,
  posixPath,
} from './fingerprint.ts';
import { isRecord } from './guards.ts';
import { processConditions } from './process-conditions.ts';
import type { RelativePath } from './stage.ts';
import type { Reason } from './status.ts';

export type UntrackedCode = Extract<
  Reason,
  { readonly kind: 'untracked-code' }
>;

/**
 * A package as a stage's code reaches it. Several installed copies of one
 * name are one package, with the values of each copy sorted and joined by ", ".
 */
export type PackageIdentity = {
  /** The sha256 of the installed bytes of each copy: what plan compares. */
  readonly fingerprint: string;
  /** The version of each copy, for people: a reason names it. */
  readonly version: string;
};

/** What the code of a stage is, as plan compares it with the lock. */
export type CodeIdentity = {
  /** Each own module by its path relative to the root, with its sha256. */
  readonly modules: ReadonlyMap<RelativePath, string>;
  /** Each package by name. */
  readonly packages: ReadonlyMap<string, PackageIdentity>;
  readonly untracked: readonly UntrackedCode[];
};

/**
 * What one plan or one run reads the code with. oxc-resolver caches what it
 * read of the disk, and each installed package is hashed once for every
 * stage that reaches it, so a later plan makes its own reader and sees files
 * that changed since.
 */
export class CodeReader {
  readonly resolver: ResolverFactory;
  // The fingerprint of each installed package, by the real path of its
  // package.json. The stages are read one at a time, so no two reads of one
  // package overlap.
  readonly #packages = new Map<string, string>();

  // The resolver resolves as Node's ESM loader does in this process: the
  // conditions of its imports, a relative specifier with its extension, and
  // the legacy main of a package without exports, which looks up index files.
  // It gives a path with its links in it, and realPath resolves them: the
  // resolver's own real path is a string, with U+FFFD for each byte that is not
  // UTF-8, so it can name another file.
  constructor() {
    this.resolver = new ResolverFactory({
      conditionNames: [...processConditions()],
      mainFields: ['main'],
      extensions: ['.js', '.json', '.node'],
      fullySpecified: true,
      builtinModules: true,
      symlinks: false,
    });
  }

  async packageFingerprint(manifestPath: string): Promise<string> {
    const real = requireText(await realPath(manifestPath));
    const known = this.#packages.get(real);
    if (known !== undefined) return known;
    const fingerprint = await installedBytes(real);
    this.#packages.set(real, fingerprint);
    return fingerprint;
  }
}

// The extensions whose imports Node follows; any other module (JSON, an
// addon, WebAssembly) is hashed and has no imports.
const parsed = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']);

/** The code identity of a stage's entry modules: their static import closure. */
export async function codeIdentity(
  root: string,
  reader: CodeReader,
  entries: readonly URL[],
): Promise<CodeIdentity> {
  const modules = new Map<RelativePath, string>();
  const installed = new Map<string, Copies>();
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
      file = requireText(await realPath(listed));
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
      untracked.push(untrackedCode(listed, listed, 'unresolved'));
      continue;
    }
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.split(/[/\\]/).includes('node_modules')) {
      await walkPackage(
        await packageOf(file),
        reader,
        installed,
        walkedPackages,
      );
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
      const resolved = resolve(reader.resolver, file, request.specifier);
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
      [...installed].map(([name, copies]) => [
        name,
        {
          fingerprint: [...copies.fingerprints].sort().join(', '),
          version: [...copies.versions].sort().join(', '),
        },
      ]),
    ),
    untracked,
  };
}

// The installed copies of one package name.
type Copies = {
  readonly fingerprints: Set<string>;
  readonly versions: Set<string>;
};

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
  const [error] = errors;
  if (error !== undefined)
    throw new SyntaxError(
      `The code module ${file} does not parse: ${error.message}`,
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
    const literal =
      /^(['"])(?<specifier>.*)\1$/s.exec(text) ??
      /^`(?<specifier>[^`$\\]*)`$/.exec(text);
    const specifier = literal?.groups?.['specifier'];
    requests.push(
      specifier === undefined
        ? { kind: 'dynamic', text }
        : { kind: 'static', specifier },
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
  const { name, version, dependencies, peerDependencies } = manifest;
  if (typeof name !== 'string' || typeof version !== 'string') return undefined;
  return {
    manifestPath,
    name,
    version,
    dependencies: [
      ...(isRecord(dependencies) ? Object.keys(dependencies) : []),
      ...(isRecord(peerDependencies) ? Object.keys(peerDependencies) : []),
    ],
  };
}

// Records the package and every package under it in the installed tree:
// each entry of `dependencies` and of `peerDependencies`, found from the
// folder of the package that declares it, as Node finds it. A dependency
// that is not installed is code that never runs, so it is left out. The
// `optionalDependencies` are not walked: they are mostly native bindings
// named for a platform (`@oxc-parser/binding-linux-x64-gnu`), so walking
// them would give a lock a key for each machine (ADR 0010, ADR 0011).
async function walkPackage(
  start: InstalledPackage,
  reader: CodeReader,
  copies: Map<string, Copies>,
  walked: Set<string>,
): Promise<void> {
  const queue = [start];
  for (const installed of queue) {
    if (walked.has(installed.manifestPath)) continue;
    walked.add(installed.manifestPath);
    const known = copies.get(installed.name) ?? {
      fingerprints: new Set<string>(),
      versions: new Set<string>(),
    };
    known.fingerprints.add(
      await reader.packageFingerprint(installed.manifestPath),
    );
    known.versions.add(installed.version);
    copies.set(installed.name, known);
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
    if (isErrno(error, 'ERR_MODULE_NOT_FOUND')) return undefined;
    throw error;
  }
}

// The fingerprint of an installed package (ADR 0011): the sha256 of the
// sorted list of its files, each by its POSIX path in the package's folder
// with its sha256. A nested node_modules is left out: each package in it that
// the code reaches is recorded under its own name. A symbolic link is
// recorded by its text and not followed, so a link that leaves the folder
// adds nothing from outside it.
async function installedBytes(manifestPath: string): Promise<string> {
  const folder = dirname(manifestPath);
  const files: [RelativePath, string][] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const { path: onDisk, entry } of await entriesIn(directory)) {
      const path = requireText(onDisk);
      if (basename(path) === 'node_modules') continue;
      const shown = posixPath(relative(folder, path));
      if (entry.isDirectory()) await walk(path);
      else if (entry.isSymbolicLink())
        files.push([shown, linkEntry(await linkText(path))]);
      else if (entry.isFile())
        files.push([
          shown,
          shown === 'package.json'
            ? await manifestFingerprint(path)
            : await packageFileFingerprint(path),
        ]);
    }
  };
  await walk(folder);
  files.sort(([a], [b]) => (a < b ? -1 : 1));
  return `sha256:${hash('sha256', JSON.stringify(files))}`;
}

// A text that is not UTF-8 is recorded by its bytes, so two such texts differ.
function linkEntry(link: DiskName): string {
  return link.kind === 'text'
    ? `link:${link.text}`
    : `link-bytes:${link.bytes.toHex()}`;
}

// The largest file of a package that is read whole: the files of a package
// are many and small, and a read of each is 13 times faster than a stream of
// each (10,217 files of 300 packages: 0.5 s, against 6.6 s). A larger file,
// such as a model's weights, is streamed, so a plan holds no such buffer.
const wholeRead = 64 * 1024 * 1024;

// The sha256 of a file of a package.
async function packageFileFingerprint(path: string): Promise<string> {
  await using file = await open(path);
  const sha256 = createHash('sha256');
  if ((await file.stat()).size <= wholeRead)
    sha256.update(await file.readFile());
  else await pipeline(file.createReadStream({ autoClose: false }), sha256);
  return `sha256:${sha256.digest('hex')}`;
}

// The fields of a package.json that each release rewrites and that do not
// decide what runs: the version, which a reason shows, and the ranges of the
// dependencies. The installed tree decides what runs: each installed
// dependency and peer dependency that the walk reaches has its own
// fingerprint; a development dependency never runs; an optional dependency
// is not walked (see walkPackage).
const releaseFields = new Set([
  'version',
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]);

// The sha256 of a package.json's canonical JSON (RFC 8785) without its
// release fields.
async function manifestFingerprint(path: string): Promise<string> {
  const manifest: unknown = JSON.parse(await readFile(path, 'utf8'));
  const kept = isRecord(manifest)
    ? Object.fromEntries(
        Object.entries(manifest).filter(([field]) => !releaseFields.has(field)),
      )
    : manifest;
  return canonicalFingerprint(kept);
}
