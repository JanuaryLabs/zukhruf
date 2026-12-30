import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
} from '@nx/devkit';
import * as ts from 'typescript';

import { movePackage } from '../moved-package.ts';

const name = 'move-parameterized-test-to-testrig';

const FROM = '@zukhruf/parameterized-test';
const TO = '@testrig/parameterized';
/** The first release of the package under its new name. */
const VERSION = '0.1.1';

const HOOK = '.husky/pre-push.ts';

/** The words of the hook of init about NewestRelease, before and after it lists two scopes. */
const COMMENT = {
  before: `// moves the @zukhruf packages to their newest release, with the migrations of
// @zukhruf/nx, in a commit of its own before Build proves it.`,
  after: `// moves the @zukhruf and @testrig packages to their newest release, with the
// migrations of @zukhruf/nx, in a commit of its own before Build proves it.`,
};

/**
 * #9618: @zukhruf/parameterized-test is @testrig/parameterized, from a repo of
 * its own, with the same exports. So the name alone changes: in each source
 * file, wherever the file writes it, and in each manifest, where the pin keeps
 * its style. The NewestRelease step of the pre-push hook gets the scope
 * @testrig, since a scope that it does not list never moves. A document that
 * names the package stays, because it can record the past, and is a next step.
 */
export default async function moveParameterizedTestToTestrig(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const scope = listScope(tree);
  const { nextSteps } = await movePackage(tree, name, {
    from: FROM,
    to: TO,
    version: VERSION,
  });
  return { nextSteps: [...scope, ...nextSteps] };
}

/** Adds '@testrig' to each `new NewestRelease({ scopes: ['@zukhruf', …] })` of the hook, or gives the edit as a next step. */
function listScope(tree: Tree): string[] {
  const before = tree.read(HOOK, 'utf8');
  if (before === null || !/\bNewestRelease\b/.test(before)) return [];
  if (/['"]@testrig['"]/.test(before)) return [];
  const source = ts.createSourceFile(
    HOOK,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const changes: StringChange[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node) &&
      node.expression.getText() === 'NewestRelease'
    ) {
      const last = scopesOf(node)?.elements.at(-1);
      if (last !== undefined)
        changes.push({
          type: ChangeType.Insert,
          index: last.getEnd(),
          text: `, '@testrig'`,
        });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (changes.length !== 1)
    return [
      `${name}: add '@testrig' to the scopes of NewestRelease in ${HOOK} by hand, or the pin of ${TO} never moves`,
    ];
  tree.write(
    HOOK,
    applyChangesToString(before, changes).replace(
      COMMENT.before,
      COMMENT.after,
    ),
  );
  return [];
}

/** The list of `new NewestRelease({ scopes: […] })`. */
function scopesOf(
  call: ts.NewExpression,
): ts.ArrayLiteralExpression | undefined {
  const [options] = call.arguments ?? [];
  if (options === undefined || !ts.isObjectLiteralExpression(options))
    return undefined;
  for (const property of options.properties)
    if (
      ts.isPropertyAssignment(property) &&
      property.name.getText() === 'scopes' &&
      ts.isArrayLiteralExpression(property.initializer)
    )
      return property.initializer;
  return undefined;
}
