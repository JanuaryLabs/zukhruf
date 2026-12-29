import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

import { gitHooksImport } from '../hook-steps.ts';
import { deleteLines } from '../typescript-rewrite/syntax.ts';

const name = 'remove-fix-test';

const path = '.husky/commit-msg.ts';

const STEP = 'FixTest';

/**
 * #11967: @zukhruf/git-hooks has no FixTest, the step that refused a `fix`
 * commit with no staged test, because it asked for a test that only proves the
 * fix. The hook loses the import and each `new FixTest()` of a list. It loses
 * both or neither: with one use in another form, it stays and is a next step.
 */
export default async function removeFixTest(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const before = tree.read(path, 'utf8');
  if (before === null) return { nextSteps: [] };
  const source = ts.createSourceFile(
    path,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const names = identifiers(source);
  if (names.length === 0) return { nextSteps: [] };
  const imported = gitHooksImport(source, STEP);
  const uses = names.filter((each) => each.parent !== imported?.specifier);
  const elements = uses
    .map((use) => listElement(use))
    .filter((element) => element !== undefined);
  if (
    imported === undefined ||
    imported.specifier.propertyName !== undefined ||
    elements.length < uses.length
  ) {
    return {
      nextSteps: [
        `${name}: ${path} names ${STEP} in a form that the migration does not edit, so it stays; take ${STEP} out by hand, because @zukhruf/git-hooks no longer exports it and the hook stops each commit until then (#11967).`,
      ],
    };
  }
  const { named, specifier } = imported;
  tree.write(
    path,
    applyChangesToString(before, [
      named.elements.length === 1
        ? deleteLines(source, named.parent.parent)
        : deleteItem(source, specifier),
      ...elements.map((element) => deleteItem(source, element)),
    ]),
  );
  await formatFiles(tree);
  return { nextSteps: [] };
}

/** Each identifier `FixTest` of the code; a comment has none. */
function identifiers(source: ts.SourceFile): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === STEP) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The `new FixTest()` around its class name, when it is an element of a list. */
function listElement(use: ts.Identifier): ts.NewExpression | undefined {
  const { parent } = use;
  return ts.isNewExpression(parent) &&
    parent.expression === use &&
    ts.isArrayLiteralExpression(parent.parent)
    ? parent
    : undefined;
}

/**
 * The change that deletes an item of a comma-separated list with the comma
 * after it and the space before it. The comments around it stay, because one
 * on the line before belongs to the previous item. A copy of `deletion` in
 * update-0-8-587/remove-root-lint-hook-steps.ts, which deletes those comments.
 */
function deleteItem(source: ts.SourceFile, item: ts.Node): StringChange {
  const { text } = source;
  const comments = [
    ...(ts.getTrailingCommentRanges(text, item.getFullStart()) ?? []),
    ...(ts.getLeadingCommentRanges(text, item.getFullStart()) ?? []),
  ];
  const start = Math.max(
    item.getFullStart(),
    ...comments.map(({ end }) => end),
  );
  const comma = /^\s*,/.exec(text.slice(item.getEnd()));
  const end = item.getEnd() + (comma?.[0].length ?? 0);
  return { type: ChangeType.Delete, start, length: end - start };
}
