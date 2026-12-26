import * as ts from 'typescript';

import type { FileRewrite } from '../typescript-rewrite/file-rewrite.ts';
import { moduleName } from '../typescript-rewrite/syntax.ts';
import type { Report } from './host-linter.ts';

/**
 * `const X = new AbortController()` at the top level of a module becomes
 * `const X = new Shutdown()` when the module uses X only for `X.signal` and in
 * listeners of `reports` that only call `X.abort()`. The listeners go. It
 * stays a `const`: `using` would abort the signal at the end of the module,
 * where a server that listens still runs, and the old controller did not.
 */
export function useShutdown(
  file: FileRewrite<'Shutdown'>,
  reports: readonly Report[],
): void {
  const { source } = file;
  // One Shutdown for a file: each one writes the error of a crash, so with two
  // the program would write it twice.
  if (source.text.includes('@zukhruf/shutdown')) return;
  const starts = new Set(
    reports
      .filter(({ rule }) => rule === 'zukhruf/no-abort-only-signal-listener')
      .map(({ line, column }) =>
        source.getPositionOfLineAndCharacter(line - 1, column - 1),
      ),
  );
  const reported = source.statements
    .filter(ts.isExpressionStatement)
    .filter(
      (statement) =>
        starts.has(statement.getStart(source)) &&
        !/\/[/*]/.test(file.text(statement)),
    );
  for (const { name, controllerClass } of controllers(source)) {
    const listeners = reported.filter(({ expression }) =>
      onlyAborts(expression, name.text),
    );
    if (
      listeners.length === 0 ||
      !uses(source, name, listeners).every(
        ({ parent }) =>
          ts.isPropertyAccessExpression(parent) &&
          parent.name.text === 'signal',
      )
    )
      continue;
    file.replace(controllerClass, file.imports.value('Shutdown'));
    for (const listener of listeners) file.deleteStatement(listener);
    dropProcessImport(file, listeners);
    return;
  }
}

/** Each `const X = new AbortController()` of the module that it does not export. */
function controllers(
  source: ts.SourceFile,
): { name: ts.Identifier; controllerClass: ts.Expression }[] {
  return source.statements
    .filter(ts.isVariableStatement)
    .filter(
      ({ modifiers, declarationList }) =>
        modifiers === undefined &&
        declarationList.getFirstToken(source)?.kind ===
          ts.SyntaxKind.ConstKeyword,
    )
    .flatMap(({ declarationList }) => [...declarationList.declarations])
    .flatMap(({ name, type, initializer }) =>
      ts.isIdentifier(name) &&
      type === undefined &&
      initializer !== undefined &&
      ts.isNewExpression(initializer) &&
      initializer.expression.getText(source) === 'AbortController'
        ? [{ name, controllerClass: initializer.expression }]
        : [],
    );
}

/**
 * Whether `expression` is one `process.once(…)` whose listener calls only
 * `<name>.abort()`. The rule also reports a listener that aborts another
 * controller too, or gives a reason, which Shutdown would not.
 */
function onlyAborts(expression: ts.Expression, name: string): boolean {
  if (!ts.isCallExpression(expression) || !isMethodOfName(expression))
    return false;
  const [, listener, ...others] = expression.arguments;
  const visit = (node: ts.Node): boolean =>
    (!ts.isCallExpression(node) ||
      (node.arguments.length === 0 && isMethodOfName(node, name))) &&
    ts.forEachChild(node, (child) => !visit(child)) !== true;
  return listener !== undefined && others.length === 0 && visit(listener);
}

/** Whether `call` calls a method of a variable: of `name`, when it is given. */
function isMethodOfName({ expression }: ts.CallExpression, name?: string) {
  return (
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    (name === undefined || expression.expression.text === name)
  );
}

/** Each other use of the variable `name` in the file, outside the statements `deleted`. */
function uses(
  source: ts.SourceFile,
  name: ts.Identifier,
  deleted: readonly ts.Statement[],
): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (deleted.some((statement) => statement === node)) return;
    if (
      ts.isIdentifier(node) &&
      node !== name &&
      node.text === name.text &&
      !(
        (ts.isPropertyAccessExpression(node.parent) ||
          ts.isPropertyAssignment(node.parent)) &&
        node.parent.name === node
      )
    )
      found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Deletes `import process from 'node:process'` when only the deleted listeners read it. */
function dropProcessImport(
  file: FileRewrite<'Shutdown'>,
  listeners: readonly ts.Statement[],
): void {
  for (const statement of file.source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !/^(?:node:)?process$/.test(moduleName(statement) ?? '')
    )
      continue;
    const { name, namedBindings } = statement.importClause ?? {};
    if (
      name !== undefined &&
      namedBindings === undefined &&
      uses(file.source, name, listeners).length === 0
    )
      file.deleteStatement(statement);
  }
}
