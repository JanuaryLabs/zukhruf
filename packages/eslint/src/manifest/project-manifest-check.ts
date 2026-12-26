import { join } from 'node:path';

import {
  type ProjectFileMap,
  type ProjectGraph,
  type ProjectGraphProjectNode,
  workspaceRoot,
} from '@nx/devkit';
import nx from '@nx/eslint-plugin';
import type { Rule } from 'eslint';

import { type AstNode, isAstNode, isType } from '../authoring/ast.ts';
import { objectProperties } from '../authoring/json-ast.ts';
import { ruleOf } from '../authoring/rule-module.ts';
import {
  contextWithOptions,
  contextWithReport,
} from '../authoring/rule-options.ts';
import {
  type AskedRange,
  INSTALLED_VERSION_MESSAGES,
  checkInstalledVersion,
  installsItsRange,
} from '../nx-policy/installed-versions.ts';
import { isRecord } from '../unknown-values.ts';
import {
  cachedProjectGraph,
  projectNodeAt,
} from '../workspace/cached-project-graph.ts';
import { cachedFileMap, fileMapReader } from '../workspace/nx-file-map.ts';
import { projectOf, readJson } from '../workspace/project-manifest.ts';
import { checkedFiles } from './bundle-reach.ts';
import {
  type DemandedPackage,
  PRODUCTION_SECTIONS,
  demandedPackages,
  productionDependencies,
} from './demanded-packages.ts';
import { ModuleImports } from './module-imports.ts';
import { leavesOutside } from './project-build.ts';
import { specToWrite } from './written-spec.ts';

/** What the check of one manifest reads of the options that it gives to Nx's `dependency-checks`. */
export interface ManifestCheckOptions {
  /** Whether the project is bundled: it declares what the workspace packages that it inlines import. */
  readonly includeTransitiveDependencies: boolean;
  readonly checkMissingDependencies: boolean;
  readonly checkVersionMismatches: boolean;
  /** Left out, Nx's own default applies: the `build` target. */
  readonly buildTargets?: readonly string[] | undefined;
  readonly ignoredFiles: readonly string[];
  readonly ignoredDependencies: readonly string[];
}

type OptionsFor = (
  graph: ProjectGraph,
  project: ProjectGraphProjectNode,
  options: unknown,
  fileMap: ProjectFileMap,
) => ManifestCheckOptions;

/**
 * The npm packages whose code the runtime gives, not an install. A packaged
 * Electron app holds the Electron binary, and the npm package `electron` only
 * starts and packages the app on the developer's machine, so an app lists it
 * in `devDependencies`. The `electron` config of eslint-plugin-import-x keeps
 * the same name in its `core-modules`.
 */
const PROVIDED_BY_RUNTIME: ReadonlySet<string> = new Set(['electron']);

const MANIFEST = 'JSONExpressionStatement > JSONObjectExpression';

const nxDependencyChecks = ruleOf(nx, 'dependency-checks');

/**
 * A fix that adds `entries`, each a package and its spec, to `section` of the
 * manifest whose object is `root`, with the section when it is not there.
 */
function declaring(
  root: AstNode,
  section: string,
  entries: readonly (readonly [name: string, spec: string])[],
): (fixer: Rule.RuleFixer) => Rule.Fix {
  const lines = entries
    .map(
      ([name, spec]) =>
        `\n    ${JSON.stringify(name)}: ${JSON.stringify(spec)}`,
    )
    .join(',');
  const body = entries.length === 0 ? '{}' : `{${lines}\n  }`;
  const sections = objectProperties(root);
  const object = new Map(sections).get(section)?.['value'];
  if (isAstNode(object)) {
    const last = objectProperties(object).at(-1)?.[1];
    return (fixer) =>
      last
        ? fixer.insertTextAfter(last, `,${lines}`)
        : fixer.replaceText(object, body);
  }
  const added = `\n  ${JSON.stringify(section)}: ${body}`;
  const last = sections.at(-1)?.[1];
  return (fixer) =>
    last
      ? fixer.insertTextAfter(last, `,${added}`)
      : fixer.replaceText(root, `{${added}\n}`);
}

/** The entries of the manifest's `devDependencies`. */
function developmentDependencies(manifest: unknown): Record<string, unknown> {
  const entries = isRecord(manifest) ? manifest['devDependencies'] : undefined;
  return isRecord(entries) ? entries : {};
}

/** A package that a manifest misses, and what `specToWrite` gives for it. */
interface MissingPackage {
  readonly name: string;
  /** The project's code does not load the package where it runs. */
  readonly development: boolean;
  readonly spec: ReturnType<typeof specToWrite>;
}

/**
 * Reports the packages that the manifest whose object is `root` misses: in one
 * finding, with a fix, for each section that gets them, and in one of its own,
 * with no fix, for a package whose spec a person has to choose.
 */
function reportMissing(
  context: Rule.RuleContext,
  root: AstNode,
  projectName: string,
  missing: readonly MissingPackage[],
): void {
  const sections = new Map(objectProperties(root));
  // As Nx's fix: a manifest with only peerDependencies gets the package there.
  const production =
    PRODUCTION_SECTIONS.find((name) => sections.has(name)) ?? 'dependencies';
  const entries = new Map<string, [name: string, spec: string][]>();
  for (const { name, development, spec } of missing) {
    const section = development ? 'devDependencies' : production;
    if (typeof spec === 'string') {
      entries.set(section, [...(entries.get(section) ?? []), [name, spec]]);
      continue;
    }
    context.report({
      node: sections.get(section) ?? root,
      messageId: 'undecidedSpec',
      data: {
        projectName,
        section,
        packageName: name,
        asked: spec
          .map(({ by, range }) => `\n    - ${by} asks for ${range}`)
          .join(''),
      },
    });
  }
  for (const [section, added] of entries) {
    context.report({
      node: sections.get(section) ?? root,
      messageId: 'missingDependency',
      data: {
        projectName,
        section,
        packageNames: added.map(([name]) => `\n    - ${name}`).join(''),
      },
      fix: declaring(root, section, added),
    });
  }
}

/**
 * `context` for Nx's rule, whose finding about a manifest with no production
 * section names every package it found and whose fix writes them all, the
 * `ignored` ones too. Here the finding names the others, and its fix writes the
 * empty section, to which Nx's fix for a section then adds them.
 */
function withoutIgnoredInSection(
  context: Rule.RuleContext,
  ignored: ReadonlySet<string>,
): Rule.RuleContext {
  return contextWithReport(context, (finding) => {
    if (
      !('messageId' in finding && 'node' in finding) ||
      finding.messageId !== 'missingDependencySection' ||
      !isType(finding.node, 'JSONObjectExpression')
    ) {
      context.report(finding);
      return;
    }
    const names = [
      ...String(finding.data?.['dependencies']).matchAll(/"([^"]+)"/g),
    ].flatMap(([, name]) =>
      name === undefined || ignored.has(name) ? [] : [name],
    );
    context.report({
      ...finding,
      data: { dependencies: names.map((name) => `\n- "${name}"`).join() },
      fix: declaring(finding.node, 'dependencies', []),
    });
  });
}

/**
 * A rule that checks the manifest of the project that holds the linted
 * package.json, with the options that `optionsFor` gives for that project. It
 * runs Nx's `dependency-checks`, and replaces its two checks that read the
 * project graph alone:
 *
 * - The missing packages come from `demandedPackages`, which also reads the
 *   modules that Nx's file map lacks, checks a project without a build, and
 *   knows which workspace package asks for each package. `specToWrite` gives
 *   the spec of each. Nx's check gets their names as ignored, and reports only
 *   what it alone demands: the helpers of a compiler, such as tslib.
 * - The version check is `checkInstalledVersion`.
 *
 * The workspace root without a build is no project that ships: its manifest
 * installs the tools of the workspace. On Nx before 23.2, which has no file
 * map functions, Nx's own check finds the missing packages.
 */
export function projectManifestCheck(
  schema: NonNullable<Rule.RuleMetaData['schema']>,
  optionsFor: OptionsFor,
): Rule.RuleModule {
  return {
    meta: {
      ...nxDependencyChecks.meta,
      docs: {
        description:
          "Check that a package.json declares the packages its project needs, as the project's shape demands",
      },
      schema,
      messages: {
        ...nxDependencyChecks.meta?.messages,
        ...INSTALLED_VERSION_MESSAGES,
        undecidedSpec:
          'The "{{projectName}}" project uses "{{packageName}}", but it is missing from "{{section}}", and no spec can be copied for it:{{asked}}\nDeclare a version that each of them accepts. When there is none, change what one of them asks for.',
      },
    },
    create(context) {
      const project = projectOf(context.physicalFilename);
      // Nothing says what the project imports without the graph or a project in it.
      const graph = cachedProjectGraph();
      const node = project && graph && projectNodeAt(graph, project.root);
      if (!graph || !node) return {};
      const fileMap = cachedFileMap();
      const options = optionsFor(graph, node, context.options[0], fileMap);
      const { buildTargets = ['build'] } = options;
      if (
        node.data.root === '.' &&
        !buildTargets.some((name) => node.data.targets?.[name])
      )
        return {};
      const manifest: unknown = JSON.parse(context.sourceCode.getText());
      const production = productionDependencies(manifest);
      const developed = developmentDependencies(manifest);
      const ignored = new Set([
        ...options.ignoredDependencies,
        ...Object.keys(developed).filter((name) =>
          PROVIDED_BY_RUNTIME.has(name),
        ),
      ]);
      const reader = fileMapReader();
      const demanded =
        reader && Object.keys(fileMap).length > 0
          ? demandedPackages(
              graph,
              node,
              manifest,
              options.includeTransitiveDependencies,
              buildTargets,
              checkedFiles(fileMap, node, options, reader),
              new ModuleImports(graph, fileMap, buildTargets),
              reader,
            )
          : new Map<string, DemandedPackage>();
      const missing = new Map(
        options.checkMissingDependencies
          ? [...demanded].filter(
              ([name, { need }]) =>
                !ignored.has(name) &&
                !Object.hasOwn(production, name) &&
                (need === 'shipped' || !Object.hasOwn(developed, name)),
            )
          : [],
      );
      // A bundler that may inline npm packages takes such a workspace package's
      // own copy, so what the app installs does not reach its code.
      const hasOwnCopy = (name: string) => (asker: AskedRange) =>
        !leavesOutside(node, buildTargets, name) &&
        installsItsRange(name, asker);
      const nxIgnored = new Set([...ignored, ...missing.keys()]);
      const listeners = nxDependencyChecks.create(
        contextWithOptions(withoutIgnoredInSection(context, nxIgnored), [
          {
            ...options,
            checkVersionMismatches: false,
            ignoredDependencies: [...nxIgnored],
          },
        ]),
      );
      const nxManifest = listeners[MANIFEST];
      return {
        ...listeners,
        [MANIFEST](root: Rule.Node) {
          if (!isType(root, 'JSONObjectExpression')) return;
          const workspace = readJson(join(workspaceRoot, 'package.json'));
          const known = {
            ...productionDependencies(workspace),
            ...developmentDependencies(workspace),
          };
          reportMissing(
            context,
            root,
            node.name,
            [...missing].map(([name, found]) => ({
              name,
              development:
                found.need === 'types' || PROVIDED_BY_RUNTIME.has(name),
              spec: specToWrite(
                name,
                found,
                hasOwnCopy(name),
                developed,
                known,
              ),
            })),
          );
          // RuleListener's index type also holds the code-path handlers, which
          // take three arguments; Nx registered a selector listener here.
          if (nxManifest) Reflect.apply(nxManifest, listeners, [root]);
          if (!options.checkVersionMismatches) return;
          const sections = new Map(objectProperties(root));
          for (const section of PRODUCTION_SECTIONS) {
            const entries = objectProperties(sections.get(section)?.['value']);
            for (const [name, entry] of entries) {
              if (ignored.has(name)) continue;
              checkInstalledVersion(
                context,
                entry,
                name,
                (demanded.get(name)?.asked ?? []).filter(
                  (asker) => !hasOwnCopy(name)(asker),
                ),
              );
            }
          }
        },
      };
    },
  };
}
