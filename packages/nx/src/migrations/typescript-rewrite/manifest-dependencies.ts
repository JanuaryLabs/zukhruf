import { posix } from 'node:path';

import { type Tree, joinPathFragments, readJson } from '@nx/devkit';

import { updateJsonIfChanged } from '../workspace.ts';

const sections = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
] as const;

type Section = (typeof sections)[number];

type Manifest = Partial<Record<Section, Record<string, string>>>;

/** The packages that the new code of a rewrite imports, which a manifest may lack. */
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

/**
 * The nearest package.json up from each file, of those that declare a package
 * of `rangeOf` or `onto`, gets each package of `onto` and `alongside` that
 * the file's new code imports, at the range and in the section of the first
 * package of `rangeOf` it declares. It returns a next step for each
 * addition, and for each file that no package.json up from it declares one.
 */
export function addDependencies(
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
  let directory = posix.dirname(file);
  for (;;) {
    const path = joinPathFragments(directory, 'package.json');
    if (tree.exists(path)) {
      const manifest = readJson<Manifest>(tree, path);
      if (
        packages.some((dependency) =>
          sections.some(
            (section) => manifest[section]?.[dependency] !== undefined,
          ),
        )
      )
        return path;
    }
    if (directory === '.' || directory === '') return undefined;
    directory = posix.dirname(directory);
  }
}

function sortedKeys(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).toSorted(([a], [b]) => a.localeCompare(b)),
  );
}
