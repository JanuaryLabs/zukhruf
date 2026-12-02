import { readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { pathToFileURL } from 'node:url';

import type { Rule } from 'eslint';
import { satisfies, validRange } from 'semver';

import { isType } from '../authoring/ast.ts';
import { isRecord, stringsAt } from '../unknown-values.ts';

// Nx's own selector for an entry of `dependencies`, `peerDependencies` or
// `optionalDependencies` (@nx/eslint-plugin 24.0.6, dependency-checks.js:345).
const DEPENDENCY =
  'JSONExpressionStatement > JSONObjectExpression > JSONProperty[key.value=/^(peer|optional)?dependencies$/i] > JSONObjectExpression > JSONProperty';

/**
 * Nx's `dependency-checks`, with its version check replaced by one that reads
 * the version Node loads. Nx takes a package's installed version from the
 * project graph, which reads only the root package-lock.json
 * (dependency-checks.js:92, :256). A project with its own lockfile, a package
 * that npm nests under a project instead of hoisting it, and an `npm:` alias
 * (whose graph version is the alias) all install another version, so Nx
 * reported correct ranges and passed stale ones. Here each declared
 * dependency's range must hold the version of the package.json that Node
 * resolves from the linted manifest, and the fix writes that version. An
 * `npm:<name>@<range>` alias is checked by its range, and its fix keeps the
 * alias. A spec that names no semver range (`file:`, `workspace:`, `catalog:`,
 * a dist-tag, an alias with no range) and a package that is not installed are
 * not checked.
 */
export function withInstalledVersions(rule: Rule.RuleModule): Rule.RuleModule {
  return {
    ...rule,
    create(context) {
      const options: unknown = context.options[0];
      const listeners = rule.create(
        Object.create(context, {
          options: {
            value: [
              {
                ...(isRecord(options) ? options : {}),
                checkVersionMismatches: false,
              },
            ],
          },
        }),
      );
      // Nx returns no listeners where it checks nothing: a file that is not a
      // package.json, no cached graph, or a project without a build target.
      if (
        Object.keys(listeners).length === 0 ||
        (isRecord(options) && options['checkVersionMismatches'] === false)
      )
        return listeners;
      const ignored = new Set(stringsAt(options, 'ignoredDependencies'));
      const nxDependency = listeners[DEPENDENCY];
      return {
        ...listeners,
        [DEPENDENCY](node: Rule.Node) {
          // RuleListener's index type also holds the code-path handlers, which
          // take three arguments; Nx registered a selector listener here.
          if (nxDependency) Reflect.apply(nxDependency, listeners, [node]);
          checkInstalledVersion(context, node, ignored);
        },
      };
    },
  };
}

function checkInstalledVersion(
  context: Rule.RuleContext,
  node: Rule.Node,
  ignored: ReadonlySet<string>,
): void {
  if (!isType(node, 'JSONProperty')) return;
  const { key, value } = node;
  if (!isType(key, 'JSONLiteral') || !isType(value, 'JSONLiteral')) return;
  const packageName = key['value'];
  const spec = value['value'];
  if (typeof packageName !== 'string' || typeof spec !== 'string') return;
  const asked = askedRange(spec);
  if (ignored.has(packageName) || asked === undefined) return;
  const installed = installedVersion(packageName, context.physicalFilename);
  if (
    installed === undefined ||
    satisfies(installed, asked.range, { includePrerelease: true })
  )
    return;
  context.report({
    node,
    messageId: 'versionMismatch',
    data: { packageName, version: installed },
    fix: (fixer) =>
      fixer.replaceText(node, `"${packageName}": "${asked.spec(installed)}"`),
  });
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
