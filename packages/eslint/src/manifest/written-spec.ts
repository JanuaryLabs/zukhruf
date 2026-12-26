import { subset, validRange } from 'semver';

import type { AskedRange } from '../nx-policy/installed-versions.ts';

/** A manifest and the spec that it gives a package. */
type Asker = Pick<AskedRange, 'by' | 'range'>;

/** A spec that names a folder or a file from the folder of its manifest, as npm reads it: `file:../pad`, `./pad`. */
const PATH_SPEC = /^(?:file|link|portal):|^(?:\.{1,2}|~)?\//;

/**
 * A spec that is a subset of what each of `asked` accepts: one of their own
 * ranges, else the `installed` version. None when no such spec is there, or
 * when one of them asks for something other than a semver range, such as a
 * `file:` path, a git URL, a tag or an `npm:` alias.
 */
function sharedSpec(
  asked: readonly Asker[],
  installed: string,
): string | undefined {
  const isRange = (spec: string) => validRange(spec) !== null;
  if (!asked.every(({ range }) => isRange(range))) return undefined;
  return [...asked.map(({ range }) => range), installed].find(
    (spec) =>
      isRange(spec) &&
      asked.every(({ range }) =>
        subset(spec, range, { includePrerelease: true }),
      ),
  );
}

/**
 * The spec that the fix writes for a package that a manifest misses, or, when
 * only a person can choose one, the manifests that ask for it. It is the first
 * of:
 *
 * - one that each of `asked`, the bundled workspace packages that load the
 *   package, accepts. When there is none, each of them must have its own copy
 *   (`hasOwnCopy`), which the bundler inlines, so the app's version is the
 *   app's own matter; else a person chooses;
 * - the spec of `developed`, the manifest's own `devDependencies`;
 * - the spec of `workspace`, the workspace root's manifest, as in Nx's fix;
 * - `version`, the one in Nx's project graph.
 *
 * A path of another manifest leads nowhere from this one, so it is not copied.
 */
export function specToWrite(
  name: string,
  { version, asked }: { version: string; asked: readonly AskedRange[] },
  hasOwnCopy: (asker: AskedRange) => boolean,
  developed: Record<string, unknown>,
  workspace: Record<string, unknown>,
): string | readonly Asker[] {
  if (asked.length > 0) {
    const shared = sharedSpec(asked, version);
    if (shared !== undefined) return shared;
    if (!asked.every(hasOwnCopy)) return asked;
  }
  const own = developed[name];
  if (typeof own === 'string') return own;
  const known = workspace[name];
  const spec = typeof known === 'string' ? known : version;
  return PATH_SPEC.test(spec)
    ? [{ by: 'the workspace root', range: spec }]
    : spec;
}
