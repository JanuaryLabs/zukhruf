import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  logger,
} from '@nx/devkit';
import * as ts from 'typescript';

const name = 'add-preset-hook-steps';

/** A step that init's hook runs, by the class that @zukhruf/git-hooks exports. */
interface Step {
  name: string;
  call: string;
}

/**
 * Where the missing steps go in the array of the hook's call: NewestRelease
 * right after MergeUpstream, else first; the commit-msg steps last.
 */
type Place = { after: string } | 'end';

interface Hook {
  path: string;
  call: string;
  steps: Step[];
  place: Place;
}

const hooks: Hook[] = [
  {
    path: '.husky/pre-push.ts',
    call: 'prePush',
    steps: [
      {
        name: 'NewestRelease',
        call: "new NewestRelease({ scope: '@zukhruf' })",
      },
    ],
    place: { after: 'MergeUpstream' },
  },
  {
    path: '.husky/commit-msg.ts',
    call: 'commitMsg',
    steps: [
      { name: 'NoBreakingChange', call: 'new NoBreakingChange()' },
      { name: 'NoAttributionTrailer', call: 'new NoAttributionTrailer()' },
    ],
    place: 'end',
  },
];

/**
 * init's `.husky/pre-push.ts` runs NewestRelease({ scope: '@zukhruf' })
 * after MergeUpstream and before Build, and its `.husky/commit-msg.ts` runs
 * NoBreakingChange and NoAttributionTrailer after NxReleaseScope (ADR 0033).
 * In a repo whose hook calls `prePush([…])` or `commitMsg([…])` of
 * @zukhruf/git-hooks, each step that the hook does not name joins that import
 * and the array. A step that the hook names already stays where it is; a hook
 * with no such call is logged and left.
 */
export default async function addPresetHookSteps(tree: Tree): Promise<void> {
  let changed = false;
  for (const hook of hooks) changed = addSteps(tree, hook) || changed;
  if (changed) await formatFiles(tree);
}

function addSteps(tree: Tree, hook: Hook): boolean {
  const before = tree.read(hook.path, 'utf8');
  if (before === null) return false;
  const missing = hook.steps.filter(
    (step) => !new RegExp(`\\b${step.name}\\b`).test(before),
  );
  if (missing.length === 0) return false;
  const calls = missing.map((step) => step.call).join(', ');
  const source = ts.createSourceFile(
    hook.path,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const changes = edits(source, hook, missing);
  if (changes === undefined) {
    logger.warn(
      `${name}: ${hook.path} has no ${hook.call}([…]) of @zukhruf/git-hooks, so it stays; add ${calls} to its steps by hand (ADR 0033).`,
    );
    return false;
  }
  tree.write(hook.path, applyChangesToString(before, changes));
  logger.info(`${name}: ${hook.path} runs ${calls}`);
  return true;
}

/**
 * The edits that import the missing steps beside the hook's call and put them
 * in the array of that call, or `undefined` when the file imports no such
 * call by name from @zukhruf/git-hooks or never calls it with an array.
 */
function edits(
  source: ts.SourceFile,
  hook: Hook,
  missing: Step[],
): StringChange[] | undefined {
  const isCall = (element: ts.ImportSpecifier): boolean =>
    (element.propertyName ?? element.name).text === hook.call;
  const named = source.statements
    .filter(ts.isImportDeclaration)
    .filter(
      (declaration) =>
        ts.isStringLiteral(declaration.moduleSpecifier) &&
        declaration.moduleSpecifier.text === '@zukhruf/git-hooks',
    )
    .map((declaration) => declaration.importClause?.namedBindings)
    .find(
      (bindings): bindings is ts.NamedImports =>
        bindings !== undefined &&
        ts.isNamedImports(bindings) &&
        bindings.elements.some(isCall),
    );
  const call = named?.elements.find(isCall);
  if (named === undefined || call === undefined) return undefined;
  const steps = callSteps(source, call.name.text);
  if (steps === undefined) return undefined;
  return [
    ...importEdits(source, named, missing),
    stepEdit(source, steps, hook.place, missing),
  ];
}

/** The array literal of the first `<local>([…])` call. */
function callSteps(
  source: ts.SourceFile,
  local: string,
): ts.ArrayLiteralExpression | undefined {
  let found: ts.ArrayLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (found !== undefined) return;
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === local
    ) {
      const [steps] = node.arguments;
      if (steps !== undefined && ts.isArrayLiteralExpression(steps)) {
        found = steps;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * Each missing name before the first imported name that sorts after it, else
 * after the last one; names that land at one place keep their sorted order.
 */
function importEdits(
  source: ts.SourceFile,
  named: ts.NamedImports,
  missing: Step[],
): StringChange[] {
  const before = new Map<ts.ImportSpecifier, string[]>();
  const last: string[] = [];
  for (const step of missing.toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
    const next = named.elements.find(
      (element) => element.name.text > step.name,
    );
    if (next === undefined) last.push(step.name);
    else before.set(next, [...(before.get(next) ?? []), step.name]);
  }
  const changes: StringChange[] = [...before].map(([next, names]) => ({
    type: ChangeType.Insert,
    index: next.getStart(source),
    text: names.map((stepName) => `${stepName}, `).join(''),
  }));
  const end = named.elements.at(-1);
  if (last.length > 0 && end !== undefined) {
    changes.push({
      type: ChangeType.Insert,
      index: end.getEnd(),
      text: last.map((stepName) => `, ${stepName}`).join(''),
    });
  }
  return changes;
}

/** The missing steps in the array at their place; formatFiles lays them out. */
function stepEdit(
  source: ts.SourceFile,
  steps: ts.ArrayLiteralExpression,
  place: Place,
  missing: Step[],
): StringChange {
  const calls = missing.map((step) => step.call);
  const anchor =
    place === 'end'
      ? steps.elements.at(-1)
      : steps.elements.find((element) => isNew(element, place.after));
  if (anchor !== undefined) {
    return {
      type: ChangeType.Insert,
      index: anchor.getEnd(),
      text: calls.map((call) => `, ${call}`).join(''),
    };
  }
  const [first] = steps.elements;
  return first === undefined
    ? {
        type: ChangeType.Insert,
        index: steps.getStart(source) + 1,
        text: calls.join(', '),
      }
    : {
        type: ChangeType.Insert,
        index: first.getStart(source),
        text: calls.map((call) => `${call}, `).join(''),
      };
}

function isNew(element: ts.Expression, className: string): boolean {
  return (
    ts.isNewExpression(element) &&
    ts.isIdentifier(element.expression) &&
    element.expression.text === className
  );
}
