import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { isNodeFlagSet } from 'ts-api-utils';
import * as ts from 'typescript';

import { parsedFile } from '../workspace/parsed-file.ts';

function stringText(node: ts.Node | undefined): string | undefined {
  return node && ts.isStringLiteral(node) ? node.text : undefined;
}

// A value import, a re-export or an `import()` of a literal loads the module
// when the file runs; `import type` and `export type` are erased first.
function loadedSpecifier(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node)) {
    return node.importClause &&
      ts.isTypeOnlyImportDeclaration(node.importClause)
      ? undefined
      : stringText(node.moduleSpecifier);
  }
  if (ts.isExportDeclaration(node)) {
    return node.isTypeOnly ? undefined : stringText(node.moduleSpecifier);
  }
  if (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword
  ) {
    return stringText(node.arguments[0]);
  }
  return undefined;
}

// False when a node carries a parse error: a file Node cannot parse fails on
// its own, not on a missing build.
function collect(node: ts.Node, into: string[]): boolean {
  if (isNodeFlagSet(node, ts.NodeFlags.ThisNodeHasError)) return false;
  const specifier = loadedSpecifier(node);
  if (specifier !== undefined) into.push(specifier);
  const brokenChild = ts.forEachChild(node, (child) =>
    collect(child, into) ? undefined : child,
  );
  return brokenChild === undefined;
}

/** The module specifiers that `file` loads when Node runs it; none when it does not parse. */
export const loadedSpecifiers = parsedFile((source): readonly string[] => {
  const found: string[] = [];
  return collect(source, found) ? found : [];
});

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/**
 * The file that a relative specifier names: Node's exact path, then the
 * TypeScript file behind a `.js` name and the extensionless forms that tsx
 * resolves.
 */
export function relativeModule(
  from: string,
  specifier: string,
): string | undefined {
  const base = resolve(dirname(from), specifier);
  return [
    base,
    base.replace(/\.(c|m)?js$/, '.$1ts'),
    `${base}.ts`,
    `${base}.js`,
    resolve(base, 'index.ts'),
    resolve(base, 'index.js'),
  ].find(isFile);
}
