import { relative, sep } from 'node:path';

import * as ts from 'typescript';

import { nearestPackage } from '../workspace/package-manifest.ts';
import { readOncePerPackage } from './shipped-files.ts';

/** The npm name of the package that declares `ErrorScope`. */
const ERRORS_PACKAGE = '@zukhruf/errors';

/**
 * Whether `declaration` is the class `ErrorScope` of @zukhruf/errors, from its
 * source or from its `.d.ts`, in any copy: the package is known by the name in
 * the package.json that holds the declaring file, so an import through an
 * alias or a re-export resolves to it too.
 */
function isErrorScopeClass(declaration: ts.Declaration): boolean {
  return (
    ts.isClassDeclaration(declaration) &&
    declaration.name?.text === 'ErrorScope' &&
    nearestPackage(declaration.getSourceFile().fileName)?.name ===
      ERRORS_PACKAGE
  );
}

/** Whether `type` is an `ErrorScope` of @zukhruf/errors, as `new ErrorScope('@x/y')` gives. */
export function isErrorScope(type: ts.Type): boolean {
  return type.getSymbol()?.declarations?.some(isErrorScopeClass) ?? false;
}

/** The methods of an ErrorScope that brand a class. */
type Brand = 'brand' | 'brandOperational' | 'brandFamily';

/** The method of an ErrorScope that `call` calls to brand a class, as in `errors.brand(…)`. */
export function brandCall(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
): Brand | undefined {
  if (!ts.isPropertyAccessExpression(call.expression)) return undefined;
  const { name, expression } = call.expression;
  switch (name.text) {
    case 'brand':
    case 'brandOperational':
    case 'brandFamily':
      return isErrorScope(checker.getTypeAtLocation(expression))
        ? name.text
        : undefined;
    default:
      return undefined;
  }
}

/** The brand that a static block of `node` gives its class, with a statement such as `errors.brand(this, …)`, or with the name of the class in place of `this`. */
export function classBrand(
  node: ts.ClassLikeDeclaration,
  checker: ts.TypeChecker,
): Brand | undefined {
  const own = node.name && checker.getSymbolAtLocation(node.name);
  const isOwnClass = (argument: ts.Expression | undefined): boolean =>
    argument !== undefined &&
    (argument.kind === ts.SyntaxKind.ThisKeyword ||
      (own !== undefined && checker.getSymbolAtLocation(argument) === own));
  return node.members
    .filter((member) => ts.isClassStaticBlockDeclaration(member))
    .flatMap(({ body }) => [...body.statements])
    .filter((statement) => ts.isExpressionStatement(statement))
    .map(({ expression }) => expression)
    .filter((expression) => ts.isCallExpression(expression))
    .filter((call) => isOwnClass(call.arguments[0]))
    .map((call) => brandCall(call, checker))
    .find((brand) => brand !== undefined);
}

/** Whether `node` is a leaf: a class that `brand` or `brandOperational` brands. */
export function isLeafClass(
  node: ts.ClassLikeDeclaration,
  checker: ts.TypeChecker,
): boolean {
  const brand = classBrand(node, checker);
  return brand === 'brand' || brand === 'brandOperational';
}

/** Each `new ErrorScope(…)` of the shipped files of a package, by path and then by place in the file. */
export const packageScopes = readOncePerPackage((nodes, checker) =>
  nodes
    .filter((node) => ts.isNewExpression(node))
    .filter((node) => isErrorScope(checker.getTypeAtLocation(node))),
);

/** Where `node` is, as a message names it: its file from `root`, and its line. */
export function declaredAt(
  node: ts.Node,
  root: string,
): { readonly file: string; readonly line: number } {
  const source = node.getSourceFile();
  return {
    file: relative(root, source.fileName).split(sep).join('/'),
    line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
  };
}
