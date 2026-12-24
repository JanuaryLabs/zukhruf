import * as ts from 'typescript';

/**
 * The names that a ledger line can use for a block of a file: each declaration
 * the block reaches into, and each test it sits in, by its title. A name that
 * holds the block inside a narrower named one is left out, so the class of a
 * copied method is not a name of the copy.
 */
export function declaredNames(
  file: string,
  text: string,
  start: number,
  end: number,
): Set<string> {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const line = (position: number) =>
    source.getLineAndCharacterOfPosition(position).line + 1;
  const names = new Set<string>();
  const collect = (node: ts.Node): boolean => {
    const first = line(node.getStart(source));
    const last = line(node.end);
    if (last < start || first > end) return false;
    const collected: boolean[] = [];
    ts.forEachChild(node, (child) => {
      collected.push(collect(child));
    });
    const narrower = collected.includes(true);
    const name = declarationName(node);
    if (name === undefined) return narrower;
    if (!narrower) names.add(name);
    return narrower || (first <= start && end <= last);
  };
  collect(source);
  return names;
}

const TEST_CALL = /^(?:test|it|describe|suite)(?:\.\w+)*$/;

function declarationName(node: ts.Node): string | undefined {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isModuleDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    (ts.isVariableDeclaration(node) &&
      ts.isSourceFile(node.parent.parent.parent))
  ) {
    const { name } = node;
    return name &&
      (ts.isIdentifier(name) ||
        ts.isPrivateIdentifier(name) ||
        ts.isStringLiteral(name))
      ? name.text
      : undefined;
  }
  if (ts.isCallExpression(node)) {
    const [title] = node.arguments;
    return title &&
      ts.isStringLiteralLike(title) &&
      TEST_CALL.test(node.expression.getText())
      ? title.text
      : undefined;
  }
  return undefined;
}
