import { type Tree, formatFiles, joinPathFragments } from '@nx/devkit';
import * as ts from 'typescript';

import { devPortTs } from '../../generators/react-app/files.ts';
import { projectRootsWith } from '../workspace.ts';

const generatedPort =
  /^ {6}port: underPortless && process\.env\.PORT \? Number\(process\.env\.PORT\) : (\d+),\n/m;

/**
 * #10109. The strict rules of @zukhruf/eslint refuse the condition that
 * react-app wrote for the port of the dev server. The port that a person put
 * in place of 5173 stays, and a line in another form is the person's own: it
 * stays, with a next step where the rules refuse it too (#10725).
 */
export default async function compareDevPortWithEmpty(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const paths = projectRootsWith(tree, 'vite.config.ts').map((root) =>
    joinPathFragments(root, 'vite.config.ts'),
  );
  for (const path of paths) {
    const content = tree.read(path, 'utf-8') ?? '';
    const edited = content.replace(generatedPort, (_, port: string) =>
      devPortTs(Number(port)),
    );
    if (edited !== content) tree.write(path, edited);
  }
  await formatFiles(tree);
  // The format can move a line, so the lines are read after it.
  return {
    nextSteps: paths.flatMap((path) =>
      keptConditionSteps(path, tree.read(path, 'utf-8') ?? ''),
    ),
  };
}

/** A next step for each line that uses `process.env.PORT` as a condition. */
function keptConditionSteps(path: string, text: string): string[] {
  const source = parsed(path, text);
  if (source === undefined) {
    return [
      `compare-dev-port-with-empty: ${path} is nested too deep for the TypeScript parser, so it could not be read for conditions on process.env.PORT, which strict-boolean-expressions refuses; check it by hand (#10725).`,
    ];
  }
  const lines = new Set<number>();
  // A list and no recursion: a long expression is as deep as it is long.
  const nodes: ts.Node[] = [source];
  for (let node = nodes.pop(); node !== undefined; node = nodes.pop()) {
    if (isPort(node) && isCondition(node)) {
      const start = node.getStart(source);
      lines.add(source.getLineAndCharacterOfPosition(start).line + 1);
    }
    ts.forEachChild(node, (child) => {
      nodes.push(child);
    });
  }
  return [...lines]
    .toSorted((a, b) => a - b)
    .map(
      (line) =>
        `compare-dev-port-with-empty: ${path}:${line} uses process.env.PORT as a condition, which strict-boolean-expressions refuses, in a form that this migration does not rewrite, so it stays; compare it with the empty string by hand (#10725).`,
    );
}

/** The syntax tree, or undefined for a file so deep that the parser, which is recursive, runs out of stack. */
function parsed(path: string, text: string): ts.SourceFile | undefined {
  try {
    return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** Whether `node` is `process.env.PORT`, with dots or brackets. */
function isPort(node: ts.Node): boolean {
  const env = objectWith(node, 'PORT');
  const object = env && objectWith(env, 'env');
  return (
    object !== undefined && ts.isIdentifier(object) && object.text === 'process'
  );
}

/** The object of the access `<object>.<key>` or `<object>['<key>']`. */
function objectWith(node: ts.Node, key: string): ts.Expression | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === key ? node.expression : undefined;
  }
  return ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    node.argumentExpression.text === key
    ? node.expression
    : undefined;
}

/** Whether strict-boolean-expressions reads `node` as a condition. */
function isCondition(node: ts.Node): boolean {
  const { parent } = node;
  if (ts.isParenthesizedExpression(parent)) return isCondition(parent);
  if (ts.isPrefixUnaryExpression(parent)) {
    return parent.operator === ts.SyntaxKind.ExclamationToken;
  }
  if (ts.isConditionalExpression(parent) || ts.isForStatement(parent)) {
    return parent.condition === node;
  }
  if (
    ts.isIfStatement(parent) ||
    ts.isWhileStatement(parent) ||
    ts.isDoStatement(parent)
  ) {
    return parent.expression === node;
  }
  // The right side is a condition only where the whole expression is one.
  return (
    ts.isBinaryExpression(parent) &&
    (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      parent.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
    (parent.left === node || isCondition(parent))
  );
}
