import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

import { gitHooksImport, isNew } from '../hook-steps.ts';

const name = 'remove-root-lint-hook-steps';

const PRE_COMMIT = '.husky/pre-commit.ts';

const STEPS = ['WorkflowChecks', 'MarkdownChecks'];

/**
 * The workspace root is a project whose cached lint lints the root docs,
 * `.github` and the root manifests (ADR 0035), so @zukhruf/git-hooks drops
 * the WorkflowChecks and MarkdownChecks steps that linted them at commit
 * time. In `.husky/pre-commit.ts`, each `new WorkflowChecks()` and
 * `new MarkdownChecks()` that is an element of an array, such as the steps of
 * `preCommit([…])`, leaves it, and its name leaves the import of
 * @zukhruf/git-hooks, which goes when it names nothing else. A hook with
 * neither step stays as it is, and a hook that loses a step gets a next step
 * for `nx migrate` to print.
 */
export default async function removeRootLintHookSteps(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const before = tree.read(PRE_COMMIT, 'utf8');
  if (before === null) return { nextSteps: [] };
  const source = ts.createSourceFile(
    PRE_COMMIT,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const changes: StringChange[] = [];
  const removed: string[] = [];
  for (const step of STEPS) {
    const imported = gitHooksImport(source, step);
    if (imported === undefined) continue;
    const elements = arrayElements(source, imported.specifier.name.text);
    changes.push(...elements.map((element) => deletion(element)));
    removed.push(...elements.map((element) => element.getText(source)));
    changes.push(deletion(imported.specifier));
  }
  if (changes.length === 0) return { nextSteps: [] };
  const edited = applyChangesToString(before, changes);
  tree.write(PRE_COMMIT, withoutEmptyImport(edited));
  await formatFiles(tree);
  return {
    nextSteps: [
      `${name}: ${PRE_COMMIT} no longer runs ${removed.join(', ')}; the root project's lint lints those files (ADR 0035)`,
    ],
  };
}

/** Each `new <local>(…)` that is an element of an array literal. */
function arrayElements(source: ts.SourceFile, local: string): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isExpression(node) &&
      isNew(node, local) &&
      ts.isArrayLiteralExpression(node.parent)
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * An element of a comma-separated list with the comma after it: from the end
 * of the token before it, so that token keeps its own comma; formatFiles
 * lays the rest out.
 */
function deletion(node: ts.Node): StringChange {
  const text = node.getSourceFile().text;
  const comma = /^\s*,/.exec(text.slice(node.getEnd()));
  const start = node.getFullStart();
  const end = node.getEnd() + (comma === null ? 0 : comma[0].length);
  return { type: ChangeType.Delete, start, length: end - start };
}

/** The text without an import of @zukhruf/git-hooks that names nothing. */
function withoutEmptyImport(text: string): string {
  const source = ts.createSourceFile(
    PRE_COMMIT,
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const empty = source.statements
    .filter(ts.isImportDeclaration)
    .find(
      (declaration) =>
        ts.isStringLiteral(declaration.moduleSpecifier) &&
        declaration.moduleSpecifier.text === '@zukhruf/git-hooks' &&
        declaration.importClause?.name === undefined &&
        declaration.importClause?.namedBindings !== undefined &&
        ts.isNamedImports(declaration.importClause.namedBindings) &&
        declaration.importClause.namedBindings.elements.length === 0,
    );
  if (empty === undefined) return text;
  const start = empty.getStart(source);
  const newline = /^\r?\n/.exec(text.slice(empty.getEnd()));
  const end = empty.getEnd() + (newline === null ? 0 : newline[0].length);
  return text.slice(0, start) + text.slice(end);
}
