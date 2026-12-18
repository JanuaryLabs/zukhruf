import * as ts from 'typescript';

import { nearestPackage } from '../workspace/package-manifest.ts';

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
