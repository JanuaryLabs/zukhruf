import type { Rule } from 'eslint';

import {
  identifierName,
  importOf,
  isAstNode,
  isType,
} from '../authoring/ast.ts';

const NODE_TEST = /^(?:node:)?test$/;
const TEST_FUNCTION = /^(?:test|it)$/;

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

/** Whether `node` reads the import `imported` of node:test (`*` for the namespace). */
function isNodeTestImport(
  context: Rule.RuleContext,
  node: unknown,
  imported: string,
): boolean {
  if (!isType(node, 'Identifier')) return false;
  const binding = importOf(context, node);
  return (
    binding !== undefined &&
    NODE_TEST.test(binding.source) &&
    binding.imported === imported
  );
}

/** `test` or `it`, also as `ns.test` or as the default import, which is `test`. */
function isTestFunction(context: Rule.RuleContext, node: unknown): boolean {
  if (isType(node, 'MemberExpression')) {
    return (
      TEST_FUNCTION.test(identifierName(node['property']) ?? '') &&
      isNodeTestImport(context, node['object'], '*')
    );
  }
  return (
    TEST_FUNCTION.test(identifierName(node) ?? '') ||
    isNodeTestImport(context, node, 'default')
  );
}

/**
 * The `mock` export of node:test belongs to no test: what it patches stays
 * patched until someone calls `mock.restoreAll()`, and that call also restores
 * the mocks of every other test that runs at the same time. `t.mock` belongs to
 * the test, but only for an object the test made itself: tests/no-monkey-patch
 * refuses it on a shared object, which the tests beside it read. The export,
 * imported by name or read from the namespace, is allowed only when every use
 * of it is a `mock.module(...)` statement of the program (see
 * `isFileModuleMock`).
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
      [`ImportDeclaration[source.value=/${NODE_TEST.source}/] > ImportSpecifier[imported.name="mock"]`](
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
      [`Program:has(ImportDeclaration[source.value=/${NODE_TEST.source}/]) MemberExpression[property.name="mock"]`](
        member: Rule.Node,
      ) {
        const object = isAstNode(member) ? member['object'] : undefined;
        const isShared = isNodeTestImport(context, object, '*')
          ? !isFileModuleMock(member)
          : isTestFunction(context, object);
        if (isShared) report(member);
      },
    };
  },
};

export default rule;
