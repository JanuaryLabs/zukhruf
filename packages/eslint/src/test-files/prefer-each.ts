import type { Rule } from 'eslint';

import {
  identifierName,
  importOf,
  isAstNode,
  isType,
} from '../authoring/ast.ts';
import { DECLARATIONS, isTestCase } from './declarations.ts';

const MODIFIERS = new Set(['skip', 'only', 'todo', 'each']);
const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement']);
const ITERATIONS = new Set(['forEach', 'map']);

// The rule reports a loop over `test`, `it`, `describe` or `suite` that is imported from one of these three.
const SOURCES = new Set(['node:test', 'vitest', '@zukhruf/parameterized-test']);

/** `test`, `describe.skip`, `test.each` or `test.each(rows)`: a callee that declares, and not a call on a value named `test`. */
function declares(context: Rule.RuleContext, callee: unknown): boolean {
  if (isType(callee, 'Identifier')) {
    return (
      DECLARATIONS.has(identifierName(callee) ?? '') &&
      SOURCES.has(importOf(context, callee)?.source ?? '')
    );
  }
  if (isType(callee, 'MemberExpression')) {
    return (
      MODIFIERS.has(identifierName(callee['property']) ?? '') &&
      declares(context, callee['object'])
    );
  }
  return (
    isType(callee, 'CallExpression') && declares(context, callee['callee'])
  );
}

function isFunction(node: unknown): boolean {
  return (
    isType(node, 'ArrowFunctionExpression') ||
    isType(node, 'FunctionExpression')
  );
}

/** A for, for-in or for-of statement, or a `forEach` or `map` call whose callback `child` is. */
function isLoop(node: Rule.Node, child: Rule.Node): boolean {
  if (LOOPS.has(node.type)) return true;
  if (!isType(node, 'CallExpression') || !isFunction(child)) return false;
  const callee = node['callee'];
  const args = node['arguments'];
  return (
    isType(callee, 'MemberExpression') &&
    ITERATIONS.has(identifierName(callee['property']) ?? '') &&
    Array.isArray(args) &&
    args[0] === child
  );
}

/** The innermost loop that holds `node`, when no test case holds that loop. */
function loopOutsideTestCases(node: Rule.Node): Rule.Node | undefined {
  let loop: Rule.Node | undefined;
  for (let child = node; child.parent; child = child.parent) {
    if (isTestCase(child)) return undefined;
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
const rule: Rule.RuleModule = {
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
    const loops = new Set<Rule.Node>();
    return {
      CallExpression(node: Rule.Node) {
        if (!isAstNode(node) || !declares(context, node['callee'])) return;
        const loop = loopOutsideTestCases(node);
        if (loop !== undefined) loops.add(loop);
      },
      'Program:exit'() {
        for (const loop of loops) {
          context.report({ node: loop, messageId: 'preferEach' });
        }
      },
    };
  },
};

export default rule;
