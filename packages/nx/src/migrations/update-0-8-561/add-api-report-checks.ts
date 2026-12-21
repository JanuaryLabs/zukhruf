import { basename, dirname } from 'node:path';

import {
  ChangeType,
  type NxJsonConfiguration,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  readJson,
  updateJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

import { type Manifest, typesEntries } from '../../api-report/exports.ts';
import { addLines } from '../../generators/add-lines.ts';
import { apiReportPrettierignore } from '../../generators/init/files.ts';
import { placeStandardPlugin } from '../../generators/init/nx-json.ts';
import {
  addHookSteps,
  gitHooksImport,
  isNew,
  stepCalls,
} from '../hook-steps.ts';
import { hasPlugin, ranInit } from '../workspace.ts';

const name = 'add-api-report-checks';

const COMMIT_MSG = '.husky/commit-msg.ts';

const PRE_PUSH = '.husky/pre-push.ts';

const PLUGIN = '@zukhruf/nx/api-report';

const TARGET = 'api-report';

/**
 * #8368: init's `.husky/commit-msg.ts` runs ReleaseType, FixTest and
 * ConsumerItems after its other steps, its `.husky/pre-push.ts` builds
 * `api-report` too, its nx.json registers `@zukhruf/nx/api-report` (ADR 0034)
 * and its .prettierignore leaves the API reports out. A repo whose nx.json
 * init wrote gets the plugin and the ignore line; a hook that calls
 * `commitMsg([…])` of @zukhruf/git-hooks gets each step that it does not name,
 * and the Build of `prePush([…])` gets the target where the plugin is
 * registered. A hook with no such call is a next step and left. A repo with a
 * published package is told to commit its first API reports.
 */
export default async function addApiReportChecks(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  let changed = false;
  if (ranInit(tree)) {
    if (!hasPlugin(tree, PLUGIN)) {
      updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => {
        nxJson.plugins = placeStandardPlugin(nxJson.plugins ?? [], PLUGIN);
        return nxJson;
      });
    }
    addLines(tree, '.prettierignore', apiReportPrettierignore);
  }

  const steps = addHookSteps(tree, {
    path: COMMIT_MSG,
    call: 'commitMsg',
    steps: [
      { name: 'ReleaseType', call: 'new ReleaseType()' },
      { name: 'FixTest', call: 'new FixTest()' },
      { name: 'ConsumerItems', call: 'new ConsumerItems()' },
    ],
    place: 'last',
  });
  if (steps.kind === 'no-call') {
    nextSteps.push(
      `${name}: ${COMMIT_MSG} has no commitMsg([…]) of @zukhruf/git-hooks, so it stays; add ${stepCalls(steps.steps)} to its steps by hand (ADR 0034).`,
    );
  } else if (steps.kind === 'added') {
    nextSteps.push(`${name}: ${COMMIT_MSG} runs ${stepCalls(steps.steps)}`);
    changed = true;
  }

  const registered = hasPlugin(tree, PLUGIN);
  if (registered) changed = addBuildTarget(tree, nextSteps) || changed;

  if (changed) await formatFiles(tree);

  const published = publishedPackages(tree);
  if (registered && published.length > 0) {
    nextSteps.push(
      `${name}: ${published.join(', ')} ${published.length === 1 ? 'is' : 'are'} published, and the pre-push Build now checks the API report of each; run npx nx run-many -t api-report:update and commit the etc/*.api.md files before the next push (ADR 0034).`,
    );
  }
  return { nextSteps };
}

/**
 * `'api-report'` last in the `targets` of the `new Build(…)` of
 * `.husky/pre-push.ts`. A Build with no `targets` runs `['build']`, so it gets
 * `['build', 'api-report']`. A Build whose targets are no array literal, or a
 * hook with no Build of @zukhruf/git-hooks, is a next step and left.
 */
function addBuildTarget(tree: Tree, nextSteps: string[]): boolean {
  const before = tree.read(PRE_PUSH, 'utf8');
  if (before === null) return false;
  const source = ts.createSourceFile(
    PRE_PUSH,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const change = buildEdit(source);
  if (change === 'present') return false;
  if (change === undefined) {
    nextSteps.push(
      `${name}: ${PRE_PUSH} has no new Build({ targets: […] }) of @zukhruf/git-hooks, so it stays; add '${TARGET}' to the targets it builds by hand (ADR 0034).`,
    );
    return false;
  }
  tree.write(PRE_PUSH, applyChangesToString(before, [change]));
  nextSteps.push(`${name}: ${PRE_PUSH} builds '${TARGET}'`);
  return true;
}

function buildEdit(
  source: ts.SourceFile,
): StringChange | 'present' | undefined {
  const imported = gitHooksImport(source, 'Build');
  if (imported === undefined) return undefined;
  const local = imported.specifier.name.text;
  let build: ts.NewExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (build !== undefined) return;
    if (ts.isNewExpression(node) && isNew(node, local)) {
      build = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (build === undefined) return undefined;
  const [options] = build.arguments ?? [];
  if (options === undefined) {
    return {
      type: ChangeType.Insert,
      index: build.getEnd() - 1,
      text: `{ targets: ['build', '${TARGET}'] }`,
    };
  }
  if (!ts.isObjectLiteralExpression(options)) return undefined;
  // A spread may hold the targets, so only a literal with neither gets them.
  if (options.properties.some(ts.isSpreadAssignment)) return undefined;
  const targets = options.properties.find(
    (property) =>
      property.name !== undefined &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === 'targets',
  );
  if (targets === undefined) {
    return {
      type: ChangeType.Insert,
      index: options.getStart(source) + 1,
      text: ` targets: ['build', '${TARGET}'],`,
    };
  }
  if (
    !ts.isPropertyAssignment(targets) ||
    !ts.isArrayLiteralExpression(targets.initializer)
  ) {
    return undefined;
  }
  const elements = targets.initializer.elements;
  if (
    elements.some(
      (element) => ts.isStringLiteral(element) && element.text === TARGET,
    )
  ) {
    return 'present';
  }
  const last = elements.at(-1);
  return last === undefined
    ? {
        type: ChangeType.Insert,
        index: targets.initializer.getStart(source) + 1,
        text: `'${TARGET}'`,
      }
    : { type: ChangeType.Insert, index: last.getEnd(), text: `, '${TARGET}'` };
}

/**
 * The name of each package.json outside the root that is published and has
 * an `exports` entry with a `types` declaration file: the projects that get
 * an api-report target.
 */
function publishedPackages(tree: Tree): string[] {
  // The tree's own walk, not globAsync: globAsync reads the disk through nx's
  // workspace context, which finds nothing in a tree whose root is not on
  // disk and misses files a tree holds only in memory.
  const manifests: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (basename(path) === 'package.json' && dirname(path) !== '.')
      manifests.push(path);
  });
  return manifests
    .map((path) => readJson<Manifest>(tree, path))
    .filter((manifest) => typesEntries(manifest).length > 0)
    .map((manifest) => String(manifest.name))
    .toSorted();
}
