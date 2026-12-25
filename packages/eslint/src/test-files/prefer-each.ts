import {
  ASTUtils,
  AST_NODE_TYPES,
  ESLintUtils,
  type TSESTree,
} from '@typescript-eslint/utils';

import { propertyName } from '../authoring/ast.ts';
import { eslintRule } from '../authoring/rule-module.ts';

const { CALL, ESM } = ASTUtils.ReferenceTracker;

const LOOPS = new Set<string>([
  AST_NODE_TYPES.ForStatement,
  AST_NODE_TYPES.ForInStatement,
  AST_NODE_TYPES.ForOfStatement,
]);
const ITERATIONS = new Set<string | undefined>(['forEach', 'map']);

/**
 * What a traced call declares. The callback of an unreported test is a test
 * case, but the rule does not report a loop over it.
 */
type Declares = 'test' | 'suite' | 'unreported test';

interface Trace {
  [name: string]: Trace;
}

/** `test`, `test.skip`, `test.each` or `test.only.each`: a call of it declares. */
function declaration(declares: Declares): Trace {
  const trace: Trace = { [CALL]: declares };
  return Object.assign(trace, {
    skip: trace,
    only: trace,
    todo: trace,
    each: trace,
  });
}

// In node:test, `test.test` and `test.it` are `test` itself, so a chain of them
// has no last member: UNREPORTED_TEST holds itself.
const UNREPORTED_TEST = declaration('unreported test');
const TEST_MEMBERS: Trace = {
  expectFailure: UNREPORTED_TEST,
  test: UNREPORTED_TEST,
  it: UNREPORTED_TEST,
};
Object.assign(UNREPORTED_TEST, TEST_MEMBERS);
const TEST = Object.assign(declaration('test'), TEST_MEMBERS);
const SUITE = declaration('suite');

const DECLARATIONS: Trace = {
  test: TEST,
  it: TEST,
  describe: SUITE,
  suite: SUITE,
};

const RUNNER: Trace = {
  [ESM]: true,
  ...DECLARATIONS,
  skip: UNREPORTED_TEST,
  only: UNREPORTED_TEST,
  todo: UNREPORTED_TEST,
  expectFailure: UNREPORTED_TEST,
  default: { ...TEST, ...DECLARATIONS },
};

const RUNNERS: Trace = {
  'node:test': RUNNER,
  vitest: RUNNER,
  '@zukhruf/parameterized-test': RUNNER,
};

function isFunction(node: TSESTree.Node): boolean {
  return (
    node.type === AST_NODE_TYPES.ArrowFunctionExpression ||
    node.type === AST_NODE_TYPES.FunctionExpression
  );
}

/** A for, for-in or for-of statement, or a `forEach` or `map` call whose callback `child` is. */
function isLoop(node: TSESTree.Node, child: TSESTree.Node): boolean {
  if (LOOPS.has(node.type)) return true;
  return (
    node.type === AST_NODE_TYPES.CallExpression &&
    isFunction(child) &&
    node.arguments[0] === child &&
    node.callee.type === AST_NODE_TYPES.MemberExpression &&
    ITERATIONS.has(propertyName(node.callee))
  );
}

/** The callback of one of `testCalls`, or of the call that `test.each(rows)` returns: the body of a test case. */
function isTestCase(
  node: TSESTree.Node,
  testCalls: ReadonlySet<TSESTree.Node>,
): boolean {
  const call = node.parent;
  return (
    isFunction(node) &&
    call?.type === AST_NODE_TYPES.CallExpression &&
    (testCalls.has(call) || testCalls.has(call.callee))
  );
}

/** The innermost loop that holds `node`, when no test case holds that loop. */
function loopOutsideTestCases(
  node: TSESTree.Node,
  testCalls: ReadonlySet<TSESTree.Node>,
): TSESTree.Node | undefined {
  let loop: TSESTree.Node | undefined;
  for (let child = node; child.parent; child = child.parent) {
    if (isTestCase(child, testCalls)) return undefined;
    loop ??= isLoop(child.parent, child) ? child.parent : undefined;
  }
  return loop;
}

/**
 * A loop that declares a test or a suite runs its cases as one block of code:
 * `test.each` or `suite.each` of `@zukhruf/parameterized-test` declares each case as
 * its own test, so each one has its own name and result. The rule follows
 * `jest/prefer-each` and `vitest/prefer-each`: it reports a for, for-in or
 * for-of loop, and a `forEach` or `map` callback, that calls `test`, `it`,
 * `describe` or `suite`, and not a loop inside a test case, which usually
 * checks several items of one result. Of nested loops, only the innermost one
 * that declares is reported. A function of another module, such as `test` of
 * `claude-code/testing`, is not: `@zukhruf/parameterized-test` cannot declare
 * its tests.
 */
const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Prefer test.each or suite.each of @zukhruf/parameterized-test over a loop that declares tests',
    },
    schema: [],
    messages: {
      preferEach:
        'Declare these cases with test.each or suite.each of @zukhruf/parameterized-test, not a loop: each case is then its own test, with its own name and result.',
    },
  },
  create(context) {
    return {
      Program(program) {
        const tracker = new ASTUtils.ReferenceTracker(
          context.sourceCode.getScope(program),
        );
        const calls = [...tracker.iterateEsmReferences<Declares>(RUNNERS)];
        const testCalls = new Set(
          calls.filter(({ info }) => info !== 'suite').map(({ node }) => node),
        );
        const loops = new Set<TSESTree.Node>();
        for (const { info, node } of calls) {
          if (info === 'unreported test') continue;
          const loop = loopOutsideTestCases(node, testCalls);
          if (loop !== undefined) loops.add(loop);
        }
        for (const loop of loops) {
          context.report({ node: loop, messageId: 'preferEach' });
        }
      },
    };
  },
});

export default eslintRule(rule);
