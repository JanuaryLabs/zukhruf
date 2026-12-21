import { posix } from 'node:path';

import {
  ChangeType,
  type Tree,
  applyChangesToString,
  formatFiles,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

const name = 'remove-vite-commonjs-options';

const VITE_CONFIG = /^vite\.config\.[cm]?[jt]s$/;

/**
 * The react-app and ui-package generators wrote
 * `commonjsOptions: { transformMixedEsModules: true }` into the `build` of
 * each vite.config. Vite 8 marks `build.commonjsOptions` deprecated as a
 * no-op, and @typescript-eslint/no-deprecated fails lint on it. In each
 * vite.config of the repo the property goes with its comma, when its value is
 * that object; a commonjsOptions with any other value is the host's own
 * setting, so it stays and is a next step. Each change is a next step.
 */
export default async function removeViteCommonjsOptions(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!VITE_CONFIG.test(posix.basename(path))) return;
    const before = tree.read(path, 'utf8');
    if (before === null) return;
    const source = ts.createSourceFile(
      path,
      before,
      ts.ScriptTarget.Latest,
      true,
    );
    const removals: { start: number; end: number }[] = [];
    for (const property of buildCommonjsOptions(source)) {
      const line = source.getLineAndCharacterOfPosition(
        property.getStart(source),
      ).line;
      const where = `${path}:${line + 1}`;
      if (!isGeneratedValue(property.initializer)) {
        nextSteps.push(
          `${name}: ${where} sets build.commonjsOptions to ${property.initializer.getText(source)}, so it stays; Vite 8 ignores the option and @typescript-eslint/no-deprecated fails lint on it, so remove it by hand.`,
        );
        continue;
      }
      removals.push(span(source, property));
      nextSteps.push(
        `${name}: ${where} removed ${JSON.stringify(property.getText(source))}`,
      );
    }
    if (removals.length === 0) return;
    tree.write(
      path,
      applyChangesToString(
        before,
        removals.map(({ start, end }) => ({
          type: ChangeType.Delete,
          start,
          length: end - start,
        })),
      ),
    );
  });
  await formatFiles(tree);
  return { nextSteps };
}

/** Each `commonjsOptions: …` of an object that is the value of `build: {…}`. */
function buildCommonjsOptions(
  source: ts.SourceFile,
): readonly ts.PropertyAssignment[] {
  const found: ts.PropertyAssignment[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      keyOf(node) === 'commonjsOptions' &&
      ts.isObjectLiteralExpression(node.parent) &&
      ts.isPropertyAssignment(node.parent.parent) &&
      node.parent.parent.initializer === node.parent &&
      keyOf(node.parent.parent) === 'build'
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** `{ transformMixedEsModules: true }` and nothing else. */
function isGeneratedValue(value: ts.Expression): boolean {
  if (!ts.isObjectLiteralExpression(value) || value.properties.length !== 1) {
    return false;
  }
  const [only] = value.properties;
  return (
    only !== undefined &&
    ts.isPropertyAssignment(only) &&
    keyOf(only) === 'transformMixedEsModules' &&
    only.initializer.kind === ts.SyntaxKind.TrueKeyword
  );
}

function keyOf(property: ts.PropertyAssignment): string | undefined {
  const key = property.name;
  return ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : undefined;
}

/**
 * The text that goes with `property`: from the end of the property before
 * it, so the comma after it stays as that one's; for a first property, the
 * comma after it, and its own line when it stands alone on it.
 */
function span(
  source: ts.SourceFile,
  property: ts.PropertyAssignment,
): { start: number; end: number } {
  const { properties } = property.parent;
  const previous = properties[properties.indexOf(property) - 1];
  if (previous !== undefined) {
    return { start: previous.getEnd(), end: property.getEnd() };
  }
  const text = source.text;
  let start = property.getStart(source);
  let end = property.getEnd();
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const ownLine = text.slice(lineStart, start).trim() === '';
  const after = /^[ \t]*,[ \t]*/.exec(text.slice(end));
  if (after !== null) end += after[0].length;
  if (ownLine) {
    const newline = /^[ \t]*\r?\n/.exec(text.slice(end));
    if (newline !== null) {
      start = lineStart;
      end += newline[0].length;
    }
  }
  return { start, end };
}
