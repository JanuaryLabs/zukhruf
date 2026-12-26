import { type Tree, readJson } from '@nx/devkit';
import { validRange } from 'semver';

import { manifestsAbove, updateJsonIfChanged } from '../workspace.ts';

const sections = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
] as const;

type Section = (typeof sections)[number];

type Manifest = { name?: string } & Partial<
  Record<Section, Record<string, string>>
>;

/**
 * The packages that the new code of a rewrite imports, which a manifest may
 * lack: in place of a package that the project declares, or new to it.
 */
export type ImportedPackages = ManifestDependencies | ReleaseDependency;

/** A package that is new to the projects of the repo. */
export interface ReleaseDependency {
  readonly onto: string;
  /** The package of the same release that the root package.json declares, whose range `onto` takes. */
  readonly releasedWith: string;
}

/** Packages that take the place of one that the project declares. */
export interface ManifestDependencies {
  /**
   * The packages whose range the added packages take, in order: the first
   * that a manifest declares gives its range and its section.
   */
  readonly rangeOf: readonly [string, ...string[]];
  /**
   * The package that the code moves onto: a manifest that declares it is the
   * project of the file too.
   */
  readonly onto: string;
  /** The other packages that the new code can import. */
  readonly alongside: readonly string[];
}

/** Each package that the new code can import. */
export function importedPackages(imported: ImportedPackages): string[] {
  return 'releasedWith' in imported
    ? [imported.onto]
    : [imported.onto, ...imported.alongside];
}

/**
 * Adds to the manifests what the new code of each file imports, and returns
 * the next steps.
 */
export function addImported(
  tree: Tree,
  migration: string,
  imported: ImportedPackages,
  importers: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  return 'releasedWith' in imported
    ? addReleaseDependency(tree, migration, imported, importers.keys())
    : addDependencies(tree, migration, imported, importers);
}

/**
 * The package.json of the project of each file gets `onto` in `dependencies`,
 * because the code reads it at run time, at the range that the root
 * package.json has for `releasedWith`. A manifest that declares `onto` stays.
 * It returns a next step for each addition, and for each manifest that gets
 * none because the root names no version, such as `workspace:*`.
 */
function addReleaseDependency(
  tree: Tree,
  migration: string,
  { onto, releasedWith }: ReleaseDependency,
  files: Iterable<string>,
): string[] {
  const root = readJson<Manifest>(tree, 'package.json');
  const range = declaredRange(root, [releasedWith])?.range;
  const owners = new Set(
    Iterator.from(files).map((file) => owningManifest(tree, file)),
  );
  return [...owners]
    .toSorted((a, b) => (a < b ? -1 : 1))
    .flatMap((path) => {
      const manifest = readJson<Manifest>(tree, path);
      if (declaredRange(manifest, [onto]) !== undefined) return [];
      if (range === undefined || validRange(range) === null)
        return [
          `${migration}: ${path} does not declare ${onto}, which its code imports; add it to dependencies at the version of ${releasedWith} by hand.`,
        ];
      updateJsonIfChanged(tree, path, manifest, (after) => {
        after.dependencies = sortedKeys({
          ...after.dependencies,
          [onto]: range,
        });
      });
      return [
        `${migration}: ${path} gets ${onto} ${range} in dependencies, the range of ${releasedWith} in the root package.json; run npm install`,
      ];
    });
}

/**
 * The package.json of the project that `file` is in: the nearest one with a
 * name, because npm installs nothing for a package.json that only sets the
 * module type of a folder; else the one of the root.
 */
function owningManifest(tree: Tree, file: string): string {
  return (
    manifestsAbove(tree, file).find(
      (path) => readJson<Manifest>(tree, path).name !== undefined,
    ) ?? 'package.json'
  );
}

/**
 * The nearest package.json up from each file, of those that declare a package
 * of `rangeOf` or `onto`, gets each package of `onto` and `alongside` that
 * the file's new code imports, at the range and in the section of the first
 * package of `rangeOf` it declares. It returns a next step for each
 * addition, and for each file that no package.json up from it declares one.
 */
function addDependencies(
  tree: Tree,
  migration: string,
  dependencies: ManifestDependencies,
  importers: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const nextSteps: string[] = [];
  const { rangeOf, onto, alongside } = dependencies;
  const added = [onto, ...alongside];
  const manifests = new Map<string, Set<string>>();
  for (const [path, packages] of importers) {
    const manifest = declaringManifest(tree, path, [...rangeOf, onto]);
    if (manifest === undefined) {
      for (const dependency of packages)
        nextSteps.push(
          `${migration}: ${path} imports ${dependency}, and no package.json up from it declares ${rangeOf.join(', ')} or ${onto}; add ${dependency} to its package.json at the version of ${rangeOf[0]} it installs by hand.`,
        );
      continue;
    }
    manifests.set(
      manifest,
      new Set([...(manifests.get(manifest) ?? []), ...packages]),
    );
  }
  for (const [path, packages] of [...manifests].toSorted(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    const logs: string[] = [];
    updateJsonIfChanged(
      tree,
      path,
      readJson<Manifest>(tree, path),
      (manifest) => {
        const declared = declaredRange(manifest, rangeOf);
        if (declared === undefined) return;
        const { source, section, range } = declared;
        for (const dependency of added) {
          if (
            !packages.has(dependency) ||
            sections.some((each) => manifest[each]?.[dependency] !== undefined)
          )
            continue;
          manifest[section] = sortedKeys({
            ...manifest[section],
            [dependency]: range,
          });
          logs.push(
            `gets ${dependency} ${range} in ${section}, the range of its ${source}`,
          );
        }
      },
    );
    for (const each of logs)
      nextSteps.push(`${migration}: ${path} ${each}; run npm install`);
  }
  return nextSteps;
}

/** The first package of `rangeOf` that a manifest declares, with its section and range. */
function declaredRange(
  manifest: Manifest,
  rangeOf: readonly string[],
): { source: string; section: Section; range: string } | undefined {
  for (const source of rangeOf)
    for (const section of sections) {
      const range = manifest[section]?.[source];
      if (range !== undefined) return { source, section, range };
    }
  return undefined;
}

/** The nearest package.json up from `file` that declares one of `packages`. */
function declaringManifest(
  tree: Tree,
  file: string,
  packages: readonly string[],
): string | undefined {
  return manifestsAbove(tree, file).find((path) => {
    const manifest = readJson<Manifest>(tree, path);
    return packages.some((dependency) =>
      sections.some((section) => manifest[section]?.[dependency] !== undefined),
    );
  });
}

function sortedKeys(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).toSorted(([a], [b]) => a.localeCompare(b)),
  );
}
