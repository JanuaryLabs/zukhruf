import { isAbsolute, posix } from 'node:path';

// A package of a node_modules folder that the lockfile records, and that is
// not a link: a dependency from the registry, git or a tarball.
export interface ThirdPartyPackage {
  // The name of its folder, which `import` resolves.
  readonly folder: string;
  // The name of the package in the registry: the `name` of an alias entry,
  // else the name of its folder.
  readonly name: string;
  readonly version: string | undefined;
  // npm skips an optional package that does not fit the platform.
  readonly optional: boolean;
  // A package that another package bundles in its tarball. npm never runs
  // its install scripts.
  readonly inBundle: boolean;
  readonly hasInstallScript: boolean;
  // Whether npm reads it as a package of a registry: its `resolved` is a
  // registry tarball, or the lockfile has no `resolved`, as npm does
  // (arborist lib/install-scripts.js). A package from git or a tarball is not.
  readonly fromRegistry: boolean;
  // The `os`, `cpu` and `libc` that the package fits; empty for each one.
  readonly platform: Readonly<Record<'os' | 'cpu' | 'libc', readonly string[]>>;
}

// A package of the lockfile that links to a folder outside the repo: the
// name that `import` resolves, and the folder as the lockfile names it.
export interface OutsideLink {
  readonly name: string;
  readonly target: string;
}

// The `packages` of an npm lockfile (lockfileVersion 2 or 3), keyed by the
// folder of each package, relative to the folder of the lockfile: "" for the
// root, `packages/a` for a workspace, `node_modules/x` for a dependency.
export class Lockfile {
  readonly #packages: readonly (readonly [string, unknown])[];

  private constructor(packages: readonly (readonly [string, unknown])[]) {
    this.#packages = packages;
  }

  static parse(text: string): Lockfile {
    const lockfile: unknown = JSON.parse(text);
    const packages =
      typeof lockfile === 'object' &&
      lockfile !== null &&
      'packages' in lockfile
        ? lockfile.packages
        : undefined;
    if (typeof packages !== 'object' || packages === null)
      throw new TypeError(
        'the lockfile has no "packages"; npm 7 or later writes it',
      );
    return new Lockfile(Object.entries(packages));
  }

  // The folders of the packages of the repo: the root, each workspace, and
  // each folder of the repo that a `file:` dependency links to. A key in a
  // node_modules folder is a dependency, and a key that leaves the root is a
  // folder outside the repo. The root is always there: npm writes no entry
  // for it when its package.json has no field that npm records, such as a name
  // or a dependency (@npmcli/arborist 10.0.5, lib/shrinkwrap.js:959).
  projects(): string[] {
    const recorded = this.#packages
      .map(([key]) => key)
      .filter((key) => !inNodeModules(key) && !leavesRoot(key));
    return [...new Set(['', ...recorded])];
  }

  // The dependencies that npm recorded for one project, `""` for the root,
  // in each section of its package.json, as that package.json held them when
  // npm wrote the lockfile. Undefined when the lockfile has no such project.
  specs(project: string): DependencySpecs | undefined {
    const entry = this.#packages.find(([key]) => key === project)?.[1];
    if (entry === undefined) return undefined;
    return dependencySpecs(entry);
  }

  // The packages in a node_modules folder that are not links, by their key.
  thirdParty(): Map<string, ThirdPartyPackage> {
    const packages = new Map<string, ThirdPartyPackage>();
    for (const [key, value] of this.#thirdParty()) {
      const folder = folderName(key);
      const name = field(value, 'name');
      const version = field(value, 'version');
      const resolved = field(value, 'resolved');
      packages.set(key, {
        folder,
        name: typeof name === 'string' ? name : folder,
        version: typeof version === 'string' ? version : undefined,
        optional: field(value, 'optional') === true,
        inBundle: field(value, 'inBundle') === true,
        hasInstallScript: field(value, 'hasInstallScript') === true,
        fromRegistry:
          typeof resolved !== 'string' ||
          /^https?:\/\/[^/]+\/.+\/-\/[^/]+-\d/.test(resolved),
        platform: {
          os: strings(field(value, 'os')),
          cpu: strings(field(value, 'cpu')),
          libc: strings(field(value, 'libc')),
        },
      });
    }
    return packages;
  }

  // The packages of node_modules that reach a folder of the repo through a
  // link of the lockfile: each third-party package that depends on a linked
  // package, itself or through other third-party packages. Each is given by
  // the key of the outermost package that holds it. A dependency is compared
  // by name and not resolved to one copy, so the set can hold a package too
  // many and never one too few.
  linkDependents(): Set<string> {
    const names = new Set<string>();
    for (const [key, value] of this.#packages) {
      const resolved = field(value, 'resolved');
      if (
        field(value, 'link') === true &&
        typeof resolved === 'string' &&
        !isAbsolute(resolved) &&
        !leavesRoot(posix.normalize(resolved))
      )
        names.add(folderName(key));
    }
    const dependents = new Set<string>();
    let before: number;
    do {
      before = names.size;
      for (const [key, value] of this.#thirdParty())
        if (!names.isDisjointFrom(dependencyNames(value))) {
          names.add(folderName(key));
          dependents.add(outermostPackage(key));
        }
    } while (names.size > before);
    return dependents;
  }

  // The links of the lockfile to a folder outside the repo, as `npm link
  // <folder>` writes them: a `resolved` that is absolute, or that leaves the
  // repo root from `folder`, the folder of the lockfile relative to the repo
  // root. `resolved` is relative to the folder of the lockfile, so from
  // `a/b`, `../../shared` is the folder `shared` of the repo. npm also
  // writes the target as a key that starts with `..`, but only as the target
  // of such a link, so the links name each one.
  outsideLinks(folder: string): OutsideLink[] {
    const links: OutsideLink[] = [];
    for (const [key, value] of this.#packages) {
      const resolved = field(value, 'resolved');
      if (
        inNodeModules(key) &&
        field(value, 'link') === true &&
        typeof resolved === 'string' &&
        (isAbsolute(resolved) || leavesRoot(posix.join(folder, resolved)))
      )
        links.push({ name: folderName(key), target: resolved });
    }
    return links;
  }

  // The names of the third-party packages that the lockfile marks with an
  // install script. The root and the workspace packages have the mark too,
  // but they are not third-party packages.
  withInstallScripts(): string[] {
    const names = new Set<string>();
    for (const [key, value] of this.#thirdParty())
      if (field(value, 'hasInstallScript') === true) names.add(folderName(key));
    return [...names];
  }

  *#thirdParty(): Generator<readonly [string, unknown]> {
    for (const entry of this.#packages)
      if (inNodeModules(entry[0]) && field(entry[1], 'link') !== true)
        yield entry;
  }
}

// The sections of a package.json that name dependencies, as npm records
// them for a project in the lockfile.
export const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

// The specs of each dependency section of a package.json or of a project
// entry of a lockfile: name to spec. A missing section has no names.
export type DependencySpecs = Readonly<
  Record<(typeof DEPENDENCY_SECTIONS)[number], ReadonlyMap<string, string>>
>;

export function dependencySpecs(manifest: unknown): DependencySpecs {
  const specs = (section: string): ReadonlyMap<string, string> => {
    const names = field(manifest, section);
    return new Map(
      typeof names === 'object' && names !== null
        ? Object.entries(names).flatMap(([name, spec]) =>
            typeof spec === 'string' ? [[name, spec] as const] : [],
          )
        : [],
    );
  };
  return {
    dependencies: specs('dependencies'),
    devDependencies: specs('devDependencies'),
    optionalDependencies: specs('optionalDependencies'),
    peerDependencies: specs('peerDependencies'),
  };
}

// The name of each package that a package says it can load. A package can name
// an optional peer in `peerDependenciesMeta` only.
function dependencyNames(manifest: unknown): Set<string> {
  return new Set(
    [...DEPENDENCY_SECTIONS, 'peerDependenciesMeta'].flatMap((section) => {
      const names = field(manifest, section);
      return typeof names === 'object' && names !== null
        ? Object.keys(names)
        : [];
    }),
  );
}

function inNodeModules(key: string): boolean {
  return key.split('/').includes('node_modules');
}

// The name that `import` resolves for a key in node_modules: `@s/b` for
// `node_modules/a/node_modules/@s/b`.
function folderName(key: string): string {
  return key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
}

// `packages/w/node_modules/@s/a` for
// `packages/w/node_modules/@s/a/node_modules/b`.
function outermostPackage(key: string): string {
  const segments = key.split('/');
  const name = segments.indexOf('node_modules') + 1;
  const end = name + (segments[name]?.startsWith('@') ? 2 : 1);
  return segments.slice(0, end).join('/');
}

// Whether a normalized POSIX path, relative to the repo root or to the folder
// of a lockfile, leads out of that folder.
function leavesRoot(path: string): boolean {
  return path === '..' || path.startsWith('../');
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === 'string')
    : [];
}

export function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && name in value
    ? Reflect.get(value, name)
    : undefined;
}
