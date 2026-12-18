import { ChangeType, type StringChange } from '@nx/devkit';
import * as ts from 'typescript';

/** A key of an object literal whose value this can read. */
export type Member = ts.PropertyAssignment | ts.ShorthandPropertyAssignment;

/**
 * Each key of an object literal to its member, in their order: undefined for
 * any other value, and for a literal with a spread, a method or a computed
 * key, whose keys this cannot know.
 */
export function members(
  node: ts.Expression | undefined,
): ReadonlyMap<string, Member> | undefined {
  if (node === undefined || !ts.isObjectLiteralExpression(node))
    return undefined;
  const found = new Map<string, Member>();
  for (const member of node.properties) {
    if (
      !(
        ts.isPropertyAssignment(member) ||
        ts.isShorthandPropertyAssignment(member)
      ) ||
      !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
    )
      return undefined;
    found.set(member.name.text, member);
  }
  return found;
}

/** The value of a member: its initializer, or the name a shorthand reads. */
export function initializer(member: Member): ts.Expression;
export function initializer(
  member: Member | undefined,
): ts.Expression | undefined;
export function initializer(
  member: Member | undefined,
): ts.Expression | undefined {
  if (member === undefined) return undefined;
  return ts.isPropertyAssignment(member) ? member.initializer : member.name;
}

/** The module an import declaration names. */
export function moduleName(node: ts.ImportDeclaration): string | undefined {
  return ts.isStringLiteral(node.moduleSpecifier)
    ? node.moduleSpecifier.text
    : undefined;
}

/** The module that `export … from` or `import()` names. */
export function loadedModule(node: ts.Node): string | undefined {
  let specifier: ts.Node | undefined;
  if (ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
  else if (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword
  )
    specifier = node.arguments[0];
  return specifier !== undefined && ts.isStringLiteral(specifier)
    ? specifier.text
    : undefined;
}

/**
 * The local name of each named import of a file that `exportsOf` lists for
 * its module, to the export it binds.
 */
export function importBindings<Export extends string>(
  source: ts.SourceFile,
  exportsOf: ReadonlyMap<string, ReadonlySet<Export>>,
): ReadonlyMap<string, Export> {
  const found = new Map<string, Export>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const exported = exportsOf.get(moduleName(statement) ?? '');
    const named = statement.importClause?.namedBindings;
    if (
      exported === undefined ||
      named === undefined ||
      !ts.isNamedImports(named)
    )
      continue;
    for (const element of named.elements) {
      const imported = (element.propertyName ?? element.name).text;
      const known = exported.values().find((each) => each === imported);
      if (known !== undefined) found.set(element.name.text, known);
    }
  }
  return found;
}

/** Adds to `changes` the changes that put `text` where `node` stands. */
export function replaceNode(
  changes: StringChange[],
  source: ts.SourceFile,
  node: ts.Node,
  text: string,
): void {
  const start = node.getStart(source);
  changes.push(
    { type: ChangeType.Delete, start, length: node.getEnd() - start },
    { type: ChangeType.Insert, index: start, text },
  );
}

/**
 * The method call that an expression statement makes, awaited or not:
 * `<receiver>.<method>(…);`.
 */
export function statementCall(
  statement: ts.ExpressionStatement,
): { receiver: ts.Expression; method: string } | undefined {
  const expression = ts.isAwaitExpression(statement.expression)
    ? statement.expression.expression
    : statement.expression;
  if (
    !ts.isCallExpression(expression) ||
    !ts.isPropertyAccessExpression(expression.expression)
  )
    return undefined;
  return {
    receiver: expression.expression.expression,
    method: expression.expression.name.text,
  };
}

/**
 * The change that deletes a node: with its whole line when the line holds
 * nothing else, else the node alone.
 */
export function deleteLines(
  source: ts.SourceFile,
  node: ts.Node,
): StringChange {
  const text = source.text;
  const start = node.getStart(source);
  const end = node.getEnd();
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const newline = text.indexOf('\n', end);
  const lineEnd = newline === -1 ? text.length : newline + 1;
  const alone =
    text.slice(lineStart, start).trim() === '' &&
    text.slice(end, lineEnd).trim() === '';
  return alone
    ? { type: ChangeType.Delete, start: lineStart, length: lineEnd - lineStart }
    : { type: ChangeType.Delete, start, length: end - start };
}
