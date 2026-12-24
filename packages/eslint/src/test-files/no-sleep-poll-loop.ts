import type { Rule } from 'eslint';

import {
  type AstNode,
  identifierName,
  isAstNode,
  isType,
} from '../authoring/ast.ts';
import { entriesAt } from '../unknown-values.ts';

const TIMERS = new Set(['setTimeout', 'sleep', 'delay']);
const LOOPS = new Set(['WhileStatement', 'DoWhileStatement', 'ForStatement']);
const FUNCTIONS = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

function calleeName(call: AstNode): string | undefined {
  const callee = call['callee'];
  return isType(callee, 'MemberExpression')
    ? identifierName(callee['property'])
    : identifierName(callee);
}

function isTimerCall(node: unknown): boolean {
  if (!isType(node, 'CallExpression')) return false;
  const name = calleeName(node);
  return name !== undefined && TIMERS.has(name);
}

/** `sleep(ms)`, `setTimeout(ms)` of `node:timers/promises`, or `new Promise((r) => setTimeout(r, ms))`. */
function isTimer(awaited: unknown): boolean {
  if (isTimerCall(awaited)) return true;
  if (!isType(awaited, 'NewExpression')) return false;
  const [executor] = entriesAt(awaited, 'arguments');
  const body = isAstNode(executor) ? executor['body'] : undefined;
  return (
    isTimerCall(body) ||
    (isType(body, 'BlockStatement') &&
      Array.isArray(body['body']) &&
      body['body'].some(
        (statement) =>
          isType(statement, 'ExpressionStatement') &&
          isTimerCall(statement['expression']),
      ))
  );
}

/** The loop that runs `node` again, in the same function. */
function enclosingLoop(node: AstNode): AstNode | undefined {
  let parent = node['parent'];
  while (isAstNode(parent) && !FUNCTIONS.has(parent.type)) {
    if (LOOPS.has(parent.type)) return parent;
    parent = parent['parent'];
  }
  return undefined;
}

/** The poll loop that sleeps with `awaited`: this rule reports the loop, so `tests/no-sleep` does not report the sleep. */
export function reportedLoop(awaited: AstNode): AstNode | undefined {
  return isType(awaited, 'AwaitExpression') && isTimer(awaited['argument'])
    ? enclosingLoop(awaited)
    : undefined;
}

/**
 * A loop that sleeps between checks is a hand-written `waitFor`: each copy
 * picks its own interval and deadline, and most fail with "the condition never
 * held" instead of the check's own error. `waitFor` of `@zukhruf/testing/async`
 * retries until the check passes, ends when `t.signal` aborts at the test's
 * limit, and gives the last error of the check as the cause. A `for await` loop
 * and a timer awaited in a callback that the loop builds are not polls.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow a loop that sleeps between checks' },
    schema: [],
    messages: {
      matched:
        "Use waitFor(() => { assert… }, { signal: t.signal }) from @zukhruf/testing/async: it retries until the check passes, ends at the test's limit, and gives the last error of the check.",
    },
  },
  create(context) {
    const reported = new Set<AstNode>();
    return {
      AwaitExpression(node: Rule.Node) {
        const loop = isAstNode(node) ? reportedLoop(node) : undefined;
        if (loop === undefined || reported.has(loop)) return;
        reported.add(loop);
        context.report({ node: loop, messageId: 'matched' });
      },
    };
  },
};

export default rule;
