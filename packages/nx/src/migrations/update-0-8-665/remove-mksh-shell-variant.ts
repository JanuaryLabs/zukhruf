import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

const name = 'remove-mksh-shell-variant';

const SOURCE = /\.[cm]?tsx?$/;

const shell = '@zukhruf/shell';

const variant = 'mksh';

/**
 * @zukhruf/shell no longer reads mksh: `ShellVariant` loses `'mksh'`, and
 * ksh and mksh are shells the walk does not read. An object literal typed
 * `Record<ShellVariant, …>`, by a declaration's type or by `satisfies`, with
 * a `mksh` property fails TS2353 against the new type. In each TypeScript
 * file that imports @zukhruf/shell, the `mksh` property of such an object
 * goes, with the comments above it. Every other `'mksh'` or `mksh` property
 * of those files stays, and is a next step with its file, its line and the
 * step to take by hand. Each removal is a next step.
 */
export default function removeMkshShellVariant(tree: Tree): {
  nextSteps: string[];
} {
  const nextSteps: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!SOURCE.test(path)) return;
    if (
      path.split('/').some((part) => part === 'node_modules' || part === 'dist')
    )
      return;
    const before = tree.read(path, 'utf8');
    if (before === null || !before.includes(variant)) return;
    const after = removeVariant(path, before, nextSteps);
    if (after !== before) tree.write(path, after);
  });
  return { nextSteps };
}

/**
 * The text of the file without the `mksh` properties of its records; each
 * removal and each use that stays joins `nextSteps`.
 */
function removeVariant(
  path: string,
  before: string,
  nextSteps: string[],
): string {
  const source = ts.createSourceFile(
    path,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const imports = source.statements.filter(
    (statement): statement is ts.ImportDeclaration =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === shell,
  );
  if (imports.length === 0) return before;
  const where = (node: ts.Node): string =>
    `${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  const names = variantTypeNames(imports);
  const removed = new Set<ts.Node>();
  const changes: StringChange[] = [];
  const visit = (node: ts.Node): void => {
    const record = recordLiteral(node, names);
    if (record !== undefined)
      for (const [at, property] of record.properties.entries()) {
        if (!isVariantProperty(property)) continue;
        removed.add(property.name);
        changes.push(deletion(source, property, record.properties[at - 1]));
        nextSteps.push(
          `${name}: ${where(property)} drops ${variant} from a Record<ShellVariant, …>, since ${shell}'s ShellVariant has no '${variant}'`,
        );
      }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const report = (node: ts.Node): void => {
    const named =
      ts.isStringLiteralLike(node) ||
      (ts.isIdentifier(node) && isPropertyName(node));
    if (named && node.text === variant && !removed.has(node))
      nextSteps.push(
        `${name}: ${where(node)} names '${variant}', which ${shell}'s ShellVariant no longer has and its walk reads as a shell it does not read, so it stays; check it by hand.`,
      );
    ts.forEachChild(node, report);
  };
  report(source);
  return applyChangesToString(before, changes);
}

/**
 * The names the file gives @zukhruf/shell's ShellVariant: an imported name,
 * under its alias, and `ns.ShellVariant` of a namespace import.
 */
function variantTypeNames(
  imports: readonly ts.ImportDeclaration[],
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const statement of imports) {
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings))
      names.add(`${bindings.name.text}.ShellVariant`);
    else
      for (const element of bindings.elements)
        if ((element.propertyName ?? element.name).text === 'ShellVariant')
          names.add(element.name.text);
  }
  return names;
}

/**
 * The object literal that `node` gives a `Record<ShellVariant, …>` type: the
 * initializer of a variable or class property of that type, or the operand
 * of `satisfies` that type, through parentheses and `as const`.
 */
function recordLiteral(
  node: ts.Node,
  names: ReadonlySet<string>,
): ts.ObjectLiteralExpression | undefined {
  if (
    (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
    node.type !== undefined &&
    node.initializer !== undefined &&
    isVariantRecord(node.type, names)
  )
    return objectLiteral(node.initializer);
  if (ts.isSatisfiesExpression(node) && isVariantRecord(node.type, names))
    return objectLiteral(node.expression);
  return undefined;
}

function isVariantRecord(
  type: ts.TypeNode,
  names: ReadonlySet<string>,
): boolean {
  if (
    !ts.isTypeReferenceNode(type) ||
    !ts.isIdentifier(type.typeName) ||
    type.typeName.text !== 'Record'
  )
    return false;
  const key = type.typeArguments?.[0];
  return (
    key !== undefined &&
    ts.isTypeReferenceNode(key) &&
    names.has(entityName(key.typeName))
  );
}

function entityName(name: ts.EntityName): string {
  return ts.isIdentifier(name)
    ? name.text
    : `${entityName(name.left)}.${name.right.text}`;
}

function objectLiteral(
  expression: ts.Expression,
): ts.ObjectLiteralExpression | undefined {
  if (ts.isObjectLiteralExpression(expression)) return expression;
  if (ts.isParenthesizedExpression(expression))
    return objectLiteral(expression.expression);
  if (
    ts.isAsExpression(expression) &&
    ts.isTypeReferenceNode(expression.type) &&
    ts.isIdentifier(expression.type.typeName) &&
    expression.type.typeName.text === 'const'
  )
    return objectLiteral(expression.expression);
  return undefined;
}

function isVariantProperty(
  property: ts.ObjectLiteralElementLike,
): property is ts.PropertyAssignment {
  return (
    ts.isPropertyAssignment(property) &&
    (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
    property.name.text === variant
  );
}

/** An identifier that names a property, where `mksh` is a variant's key. */
function isPropertyName(node: ts.Identifier): boolean {
  const { parent } = node;
  return (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isShorthandPropertyAssignment(parent)) &&
    parent.name === node
  );
}

/**
 * The change that deletes `property`, with the comments above it and the
 * comma after it, and a comment on the rest of its line; a last property with
 * no comma after it goes with the comma after the one before it, `previous`.
 */
function deletion(
  source: ts.SourceFile,
  property: ts.Node,
  previous: ts.Node | undefined,
): StringChange {
  let start = property.getFullStart();
  let end = property.getEnd();
  const comma = /^\s*,[ \t]*(?:\/\/[^\n]*)?/.exec(source.text.slice(end));
  if (comma !== null) end += comma[0].length;
  else if (previous !== undefined) start = previous.getEnd();
  return { type: ChangeType.Delete, start, length: end - start };
}
