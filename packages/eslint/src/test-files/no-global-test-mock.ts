import type { Rule } from 'eslint';

import { identifierName, isAstNode, isType } from '../authoring/ast.ts';

const NODE_TEST = '/^(node:)?test$/';

/**
 * `mock.module(...)` as a statement of the program itself, outside every
 * function, test and describe. node:test runs each test file in its own
 * process, so that mock lives as long as the file and reaches no other file.
 * A subject that binds a module when it loads needs it: a `t.mock.module`
 * made inside one test cannot reach later tests, because the ESM cache keeps
 * the first link.
 */
function isFileModuleMock(reference: unknown): boolean {
  const access = isAstNode(reference) ? reference['parent'] : undefined;
  const call = isAstNode(access) ? access['parent'] : undefined;
  return (
    isType(access, 'MemberExpression') &&
    access['object'] === reference &&
    access['computed'] === false &&
    identifierName(access['property']) === 'module' &&
    isType(call, 'CallExpression') &&
    call['callee'] === access &&
    isType(call['parent'], 'ExpressionStatement') &&
    isType(call['parent']['parent'], 'Program')
  );
}

/**
 * The `mock` export of node:test belongs to no test: what it patches stays
 * patched until someone calls `mock.restoreAll()`, and that call also restores
 * the mocks of every other test that runs at the same time. `t.mock` belongs to
 * the test, but only for an object the test made itself: zukhruf/no-monkey-patch
 * refuses it on a shared object, which the tests beside it read. The import is
 * allowed only when every use of it is a
 * `mock.module(...)` statement of the program (see `isFileModuleMock`).
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow the global mock of node:test',
    },
    schema: [],
    messages: {
      matched:
        "The mock of node:test belongs to no test: what it patches stays patched, and mock.restoreAll() also restores the mocks of the tests beside this one. Make the condition real (a real file, server or child process), or let the code take the dependency as an input. t.mock (the TestContext of this test) is for an object this test made itself. A fake of a shared object (an imported module, a global or a prototype) dispatches through the test's scope: getStore() of an AsyncLocalStorage that the test runs its Act in, or getTestContext() of node:test.",
    },
  },
  create(context) {
    const report = (node: Rule.Node) =>
      context.report({ node, messageId: 'matched' });
    return {
      [`ImportDeclaration[source.value=${NODE_TEST}] > ImportSpecifier[imported.name="mock"]`](
        specifier: Rule.Node,
      ) {
        const references = context.sourceCode
          .getDeclaredVariables(specifier)
          .flatMap((variable) => variable.references);
        if (
          references.length === 0 ||
          !references.every(({ identifier }) => isFileModuleMock(identifier))
        ) {
          report(specifier);
        }
      },
      [`Program:has(ImportDeclaration[source.value=${NODE_TEST}]) MemberExpression[object.name=/^(test|it)$/][property.name="mock"]`]:
        report,
    };
  },
};

export default rule;
