import * as ts from 'typescript';

import { matchesAnyGlob } from '../authoring/path-scope.ts';
import { FIXTURES, TESTS, TEST_SUPPORT } from '../files.ts';
import { nearestPackage } from '../workspace/package-manifest.ts';

/** Files the package does not ship: a test builds scopes and brands classes of its own. */
const NOT_SHIPPED = [...TESTS, ...TEST_SUPPORT, ...FIXTURES];

/** Whether the package that holds `filename` ships it. */
export function isShipped(filename: string): boolean {
  return !matchesAnyGlob(filename, NOT_SHIPPED);
}

/** Each node of the shipped files of `program` that the package at `root` holds, by path and then by place in the file. */
function shippedNodes(program: ts.Program, root: string): readonly ts.Node[] {
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  const files = program
    .getSourceFiles()
    .filter(
      (file) =>
        !file.isDeclarationFile &&
        !program.isSourceFileFromExternalLibrary(file) &&
        isShipped(file.fileName) &&
        nearestPackage(file.fileName)?.root === root,
    )
    .toSorted((a, b) => (a.fileName < b.fileName ? -1 : 1));
  for (const file of files) visit(file);
  return nodes;
}

/**
 * What `read` finds in the shipped nodes of the package at a root. A program
 * is the same object for each file of a run that it holds, and a new one after
 * an edit, so each package of a program is read once.
 */
export function readOncePerPackage<Result extends object>(
  read: (nodes: readonly ts.Node[], checker: ts.TypeChecker) => Result,
): (program: ts.Program, root: string) => Result {
  const byProgram = new WeakMap<ts.Program, Map<string, Result>>();
  return (program, root) => {
    const byRoot = byProgram.get(program) ?? new Map<string, Result>();
    byProgram.set(program, byRoot);
    const known = byRoot.get(root);
    if (known) return known;
    const result = read(shippedNodes(program, root), program.getTypeChecker());
    byRoot.set(root, result);
    return result;
  };
}
