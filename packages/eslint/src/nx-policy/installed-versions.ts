import { readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { pathToFileURL } from 'node:url';

import type { Rule } from 'eslint';
import { satisfies, validRange } from 'semver';

import { type AstNode, isType } from '../authoring/ast.ts';
import { isRecord } from '../unknown-values.ts';

/** The spec that the manifest of a workspace package gives an npm package. */
export interface AskedRange {
  /** The npm name of the workspace package. */
  readonly by: string;
  readonly range: string;
  /** The absolute path of its manifest. */
  readonly manifest: string;
}

export const INSTALLED_VERSION_MESSAGES = {
  versionMismatch:
    'The version specifier does not contain the installed version of "{{packageName}}" package: {{version}}.',
  bundledRangeMismatch:
    'The installed version of "{{packageName}}" is {{version}}, but the workspace packages that this project bundles ask for another one:{{asked}}',
};

/**
 * Reports `entry`, the declaration of `packageName` in a manifest, when it does
 * not fit the version that Node loads. Nx takes a package's installed version
 * from the project graph, which reads only the root package-lock.json. A
 * project with its own lockfile, a package that npm nests under a project
 * instead of hoisting it, and an `npm:` alias (whose graph version is the
 * alias) all install another version, so Nx's own check reported correct
 * ranges and passed stale ones. Here two ranges must hold the version of the
 * package.json that Node resolves from the linted manifest:
 *
 * - the declared one. The fix writes the installed version, and keeps the
 *   alias of `npm:<name>@<range>`. It writes nothing when a package of `asked`
 *   refuses that version: then the manifest is right and the install is old.
 * - each range of `asked`, the workspace packages whose code a bundled app
 *   holds, because their code gets that version too. It has no fix: whether
 *   the app or the workspace package moves needs a person.
 *
 * A spec that names no semver range (`file:`, `workspace:`, `catalog:`, a
 * dist-tag, an alias with no range) and a package that is not installed are
 * not checked.
 */
export function checkInstalledVersion(
  context: Rule.RuleContext,
  entry: AstNode,
  packageName: string,
  asked: readonly AskedRange[],
): void {
  const { value } = entry;
  if (!isType(value, 'JSONLiteral') || typeof value['value'] !== 'string')
    return;
  const declared = askedRange(value['value']);
  if (declared === undefined) return;
  const installed = installedVersion(packageName, context.physicalFilename);
  if (installed === undefined) return;
  const holds = (range: string) =>
    satisfies(installed, range, { includePrerelease: true });
  const refusing = asked.filter(({ range }) => {
    const spec = askedRange(range);
    return spec !== undefined && !holds(spec.range);
  });
  if (!holds(declared.range)) {
    context.report({
      node: entry,
      messageId: 'versionMismatch',
      data: { packageName, version: installed },
      fix:
        refusing.length > 0
          ? null
          : (fixer) =>
              fixer.replaceText(
                entry,
                `"${packageName}": "${declared.spec(installed)}"`,
              ),
    });
  } else if (refusing.length > 0) {
    context.report({
      node: entry,
      messageId: 'bundledRangeMismatch',
      data: {
        packageName,
        version: installed,
        asked: refusing
          .map(({ by, range }) => `\n    - ${by} asks for ${range}`)
          .join(''),
      },
    });
  }
}

/**
 * Whether the workspace package that asks for `packageName` has a version
 * inside its range where Node resolves the package from its folder.
 */
export function installsItsRange(
  packageName: string,
  { range, manifest }: AskedRange,
): boolean {
  const spec = askedRange(range);
  const installed = installedVersion(packageName, manifest);
  return (
    spec !== undefined &&
    installed !== undefined &&
    satisfies(installed, spec.range, { includePrerelease: true })
  );
}

const ALIAS = /^npm:((?:@[^/@]+\/)?[^@]+)@(.+)$/;

/**
 * The semver range that a declared spec asks for, and the spec that asks for
 * exactly `version` in the same form: `npm:<name>@<range>` keeps its alias.
 * None for a spec that names no semver range (`file:`, `workspace:`,
 * `catalog:`, a dist-tag, an alias with no range).
 */
function askedRange(
  spec: string,
): { range: string; spec: (version: string) => string } | undefined {
  const alias = ALIAS.exec(spec);
  const name = alias?.[1];
  const range = alias?.[2] ?? spec;
  if (validRange(range) === null) return undefined;
  return {
    range,
    spec: (version) =>
      name === undefined ? version : `npm:${name}@${version}`,
  };
}

/** The version Node loads for `packageName` from `manifest`; none when it is not installed. */
function installedVersion(
  packageName: string,
  manifest: string,
): string | undefined {
  let file: string | undefined;
  try {
    file = findPackageJSON(packageName, pathToFileURL(manifest));
  } catch (error) {
    if (isRecord(error) && error['code'] === 'ERR_MODULE_NOT_FOUND')
      return undefined;
    throw error;
  }
  if (file === undefined) return undefined;
  const installed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!isRecord(installed) || typeof installed['version'] !== 'string')
    throw new Error(`${file} has no version.`);
  return installed['version'];
}
