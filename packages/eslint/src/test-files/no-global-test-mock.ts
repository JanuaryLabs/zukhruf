import {
  ASTUtils,
  AST_NODE_TYPES,
  ESLintUtils,
  type TSESTree,
} from '@typescript-eslint/utils';

import { eslintRule } from '../authoring/rule-module.ts';

const { ESM, READ } = ASTUtils.ReferenceTracker;

/** `mock` as an export of the module, or as a member of its `test` and `it`. */
type Mock = 'export' | 'member';

const TEST = { mock: { [READ]: 'member' satisfies Mock } };
const TEST_EXPORTS = { [ESM]: true, test: TEST, it: TEST };
const NODE_TEST = {
  ...TEST_EXPORTS,
  mock: { [READ]: 'export' satisfies Mock },
  default: { ...TEST, test: TEST, it: TEST },
};

const RUNNERS = {
  'node:test': NODE_TEST,
  test: NODE_TEST,
  // Its `test` and `it` carry the `mock` of node:test.
  '@zukhruf/parameterized-test': TEST_EXPORTS,
};

/**
 * `mock.module(...)` as a statement of the program itself, outside every
 * function, test and describe. node:test runs each test file in its own
 * process, so that mock lives as long as the file and reaches no other file.
 * A subject that binds a module when it loads needs it: a `t.mock.module`
 * made inside one test cannot reach later tests, because the ESM cache keeps
 * the first link.
 */
function isFileModuleMock(reference: TSESTree.Node): boolean {
  const access = reference.parent;
  const call = access?.parent;
  return (
    access?.type === AST_NODE_TYPES.MemberExpression &&
    access.object === reference &&
    !access.computed &&
    access.property.type === AST_NODE_TYPES.Identifier &&
    access.property.name === 'module' &&
    call?.type === AST_NODE_TYPES.CallExpression &&
    call.callee === access &&
    call.parent.type === AST_NODE_TYPES.ExpressionStatement &&
    call.parent.parent.type === AST_NODE_TYPES.Program
  );
}

/** `export … from 'node:test'`: it reads no mock in this file. */
function isReExport(node: TSESTree.Node): boolean {
  return (
    node.type === AST_NODE_TYPES.ExportAllDeclaration ||
    node.type === AST_NODE_TYPES.ExportSpecifier
  );
}

/** The name that `import { mock }` or `const { mock } = nt` gives the mock in this file. */
function localName(node: TSESTree.Node): TSESTree.Identifier | undefined {
  if (node.type === AST_NODE_TYPES.ImportSpecifier) return node.local;
  return node.type === AST_NODE_TYPES.Property &&
    node.value.type === AST_NODE_TYPES.Identifier
    ? node.value
    : undefined;
}

/**
 * The `mock` export of node:test belongs to no test: what it patches stays
 * patched until someone calls `mock.restoreAll()`, and that call also restores
 * the mocks of every other test that runs at the same time. `t.mock` belongs to
 * the test, but only for an object the test made itself: tests/no-monkey-patch
 * refuses it on a shared object, which the tests beside it read. The export,
 * imported by name, read from the namespace or destructured from it, is allowed
 * only when every use of it is a `mock.module(...)` statement of the program
 * (see `isFileModuleMock`).
 */
const rule = ESLintUtils.RuleCreator.withoutDocs({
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
    /** Whether every use of the `mock` that `node` imports or reads is a file-level `mock.module(...)`. */
    const isFileMock = (node: TSESTree.Node): boolean => {
      const name = localName(node);
      if (name === undefined) return isFileModuleMock(node);
      const variable = ASTUtils.findVariable(
        context.sourceCode.getScope(name),
        name,
      );
      const reads =
        variable?.references.filter((reference) => reference.isRead()) ?? [];
      return (
        reads.length > 0 &&
        reads.every(({ identifier }) => isFileModuleMock(identifier))
      );
    };
    return {
      Program(program) {
        const tracker = new ASTUtils.ReferenceTracker(
          context.sourceCode.getScope(program),
        );
        // The tracker gives a read once for each path that leads to it.
        const shared = new Set<TSESTree.Node>();
        for (const { info, node } of tracker.iterateEsmReferences<Mock>(
          RUNNERS,
        )) {
          if (isReExport(node)) continue;
          if (info === 'member' || !isFileMock(node)) shared.add(node);
        }
        for (const node of shared) {
          context.report({ node, messageId: 'matched' });
        }
      },
    };
  },
});

export default eslintRule(rule);
