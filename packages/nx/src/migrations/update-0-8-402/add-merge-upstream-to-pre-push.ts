import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  logger,
} from '@nx/devkit';
import * as ts from 'typescript';

const name = 'add-merge-upstream-to-pre-push';

const PATH = '.husky/pre-push.ts';

const STEP = 'MergeUpstream';

/**
 * @zukhruf/git-hooks 0.8.401 adds the pre-push step MergeUpstream, which
 * merges the remote branch of HEAD's branch as git pull does and stops the
 * push once (git-hooks ADR 0008), and init's `.husky/pre-push.ts` runs it
 * first. In a repo whose `.husky/pre-push.ts` calls `prePush([…])` of
 * @zukhruf/git-hooks, `MergeUpstream` joins that import and `new
 * MergeUpstream()` becomes the first step. A hook that names MergeUpstream
 * already stays; one with no such call is logged and left.
 */
export default async function addMergeUpstreamToPrePush(
  tree: Tree,
): Promise<void> {
  const before = tree.read(PATH, 'utf8');
  if (before === null || /\bMergeUpstream\b/.test(before)) return;
  const source = ts.createSourceFile(
    PATH,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const changes = edits(source);
  if (changes === undefined) {
    logger.warn(
      `${name}: ${PATH} has no prePush([…]) of @zukhruf/git-hooks, so it stays; add new ${STEP}() as its first step by hand (git-hooks ADR 0008).`,
    );
    return;
  }
  tree.write(PATH, applyChangesToString(before, changes));
  logger.info(`${name}: ${PATH} runs new ${STEP}() first`);
  await formatFiles(tree);
}

/**
 * The edits that import MergeUpstream beside `prePush` and put it first in
 * the array of the `prePush` call, or `undefined` when the file imports no
 * `prePush` by name from @zukhruf/git-hooks or never calls it with an array.
 */
function edits(source: ts.SourceFile): StringChange[] | undefined {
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
        bindings.elements.some(isPrePush),
    );
  const prePush = named?.elements.find(isPrePush);
  if (named === undefined || prePush === undefined) return undefined;
  const steps = prePushSteps(source, prePush.name.text);
  if (steps === undefined) return undefined;
  return [importEdit(source, named, prePush), stepEdit(source, steps)];
}

function isPrePush(element: ts.ImportSpecifier): boolean {
  return (element.propertyName ?? element.name).text === 'prePush';
}

/** The array literal of the first `<local>([…])` call. */
function prePushSteps(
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
 * MergeUpstream before the first imported name that sorts after it, else
 * after the last one.
 */
function importEdit(
  source: ts.SourceFile,
  named: ts.NamedImports,
  prePush: ts.ImportSpecifier,
): StringChange {
  const next = named.elements.find((element) => element.name.text > STEP);
  return next === undefined
    ? {
        type: ChangeType.Insert,
        index: (named.elements.at(-1) ?? prePush).getEnd(),
        text: `, ${STEP}`,
      }
    : {
        type: ChangeType.Insert,
        index: next.getStart(source),
        text: `${STEP}, `,
      };
}

/**
 * `new MergeUpstream()` as the first element: on a line of its own, with the
 * indentation of the first step, when that step starts a line; else inline.
 */
function stepEdit(
  source: ts.SourceFile,
  steps: ts.ArrayLiteralExpression,
): StringChange {
  const [first] = steps.elements;
  if (first === undefined) {
    return {
      type: ChangeType.Insert,
      index: steps.getStart(source) + 1,
      text: `new ${STEP}()`,
    };
  }
  const start = first.getStart(source);
  const text = source.text;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const indent = text.slice(lineStart, start);
  return {
    type: ChangeType.Insert,
    index: start,
    text: /^[ \t]*$/.test(indent)
      ? `new ${STEP}(),\n${indent}`
      : `new ${STEP}(), `,
  };
}
