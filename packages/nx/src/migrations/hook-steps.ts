import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
} from '@nx/devkit';
import * as ts from 'typescript';

/** A step of a hook, by the class that @zukhruf/git-hooks exports. */
export interface HookStep {
  name: string;
  call: string;
}

/**
 * Where the missing steps go in the array of the hook's call: first, last,
 * or right after the step of a class, else first.
 */
export type Place = 'first' | 'last' | { after: string };

export interface HookSteps {
  path: string;
  call: 'prePush' | 'commitMsg';
  steps: HookStep[];
  place: Place;
}

/**
 * What `addHookSteps` did: `added` and `no-call` carry the steps that the hook
 * did not name; `no-call` means the hook stays, since it has no such call.
 */
export type HookStepsResult =
  | { kind: 'unchanged' }
  | { kind: 'added'; steps: HookStep[] }
  | { kind: 'no-call'; steps: HookStep[] };

/**
 * In a hook that calls `prePush([…])` or `commitMsg([…])` of
 * @zukhruf/git-hooks, each step that the hook does not name joins that import
 * and the array at its place. A step that the hook names already stays where
 * it is, and a missing hook stays missing. The caller logs the result and runs
 * formatFiles, which lays the inserted text out.
 */
export function addHookSteps(tree: Tree, hook: HookSteps): HookStepsResult {
  const before = tree.read(hook.path, 'utf8');
  if (before === null) return { kind: 'unchanged' };
  const missing = hook.steps.filter(
    (step) => !new RegExp(`\\b${step.name}\\b`).test(before),
  );
  if (missing.length === 0) return { kind: 'unchanged' };
  const source = ts.createSourceFile(
    hook.path,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const changes = edits(source, hook, missing);
  if (changes === undefined) return { kind: 'no-call', steps: missing };
  tree.write(hook.path, applyChangesToString(before, changes));
  return { kind: 'added', steps: missing };
}

/** The calls of the steps as a hook's array lists them, for a log line. */
export function stepCalls(steps: HookStep[]): string {
  return steps.map((step) => step.call).join(', ');
}

/**
 * The named imports of @zukhruf/git-hooks that hold `name`, and its
 * specifier, whose `name` is the local name of the import.
 */
export function gitHooksImport(
  source: ts.SourceFile,
  name: string,
): { named: ts.NamedImports; specifier: ts.ImportSpecifier } | undefined {
  const isName = (element: ts.ImportSpecifier): boolean =>
    (element.propertyName ?? element.name).text === name;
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
        bindings.elements.some(isName),
    );
  const specifier = named?.elements.find(isName);
  return named === undefined || specifier === undefined
    ? undefined
    : { named, specifier };
}

/**
 * The edits that import the missing steps beside the hook's call and put them
 * in the array of that call, or `undefined` when the file imports no such
 * call by name from @zukhruf/git-hooks or never calls it with an array.
 */
function edits(
  source: ts.SourceFile,
  hook: HookSteps,
  missing: HookStep[],
): StringChange[] | undefined {
  const imported = gitHooksImport(source, hook.call);
  if (imported === undefined) return undefined;
  const steps = callSteps(source, imported.specifier.name.text);
  if (steps === undefined) return undefined;
  return [
    ...importEdits(source, imported.named, missing),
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
  missing: HookStep[],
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
  missing: HookStep[],
): StringChange {
  const calls = missing.map((step) => step.call);
  const anchor =
    place === 'first'
      ? undefined
      : place === 'last'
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

/** Whether `element` is `new <className>(…)`. */
export function isNew(element: ts.Expression, className: string): boolean {
  return (
    ts.isNewExpression(element) &&
    ts.isIdentifier(element.expression) &&
    element.expression.text === className
  );
}
