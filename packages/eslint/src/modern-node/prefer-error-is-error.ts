import type { Rule } from 'eslint';
import unicorn from 'eslint-plugin-unicorn';

import {
  type AstNode,
  argumentsOf,
  identifierName,
  isType,
  parentOf,
  propertyName,
  unwrap,
} from '../authoring/ast.ts';
import { ruleOf } from '../authoring/rule-module.ts';
import { contextWithReport } from '../authoring/rule-options.ts';

const community = ruleOf(unicorn, 'prefer-error-is-error');

/** Whether two members have the same key, fixed in the source: `x.name` and `x['name']` do, `x.#name` has another, and `x[name]` has none. */
function hasSameKey(a: AstNode, b: AstNode): boolean {
  const [key, other] = [a['property'], b['property']];
  if (isType(key, 'PrivateIdentifier')) {
    return isType(other, 'PrivateIdentifier') && key['name'] === other['name'];
  }
  const name = propertyName(a);
  return name !== undefined && name === propertyName(b);
}

/**
 * Whether two reads give the same value: of the same name, `this` or member
 * with a fixed key. Two calls, or two reads of `x[k]`, may not.
 */
function isSameValue(a: unknown, b: unknown): boolean {
  const [one, other] = [unwrap(a), unwrap(b)];
  if (isType(one, 'MemberExpression') && isType(other, 'MemberExpression')) {
    return (
      hasSameKey(one, other) && isSameValue(one['object'], other['object'])
    );
  }
  if (isType(one, 'ThisExpression')) return isType(other, 'ThisExpression');
  const name = identifierName(one);
  return name !== undefined && name === identifierName(other);
}

/** Whether `node` is `Error.isError(value)`. */
function isErrorCheck(node: unknown, value: unknown): boolean {
  if (!isType(node, 'CallExpression')) return false;
  const callee = node['callee'];
  return (
    isType(callee, 'MemberExpression') &&
    identifierName(callee['object']) === 'Error' &&
    propertyName(callee) === 'isError' &&
    isSameValue(argumentsOf(node)[0], value)
  );
}

function isNot(node: unknown): node is AstNode {
  return isType(node, 'UnaryExpression') && node['operator'] === '!';
}

function isAndOr(node: unknown): node is AstNode {
  return (
    isType(node, 'LogicalExpression') &&
    (node['operator'] === '&&' || node['operator'] === '||')
  );
}

/** The operands of the chain of `operator` that `node` is the top of; only `node` when it is of another kind. */
function chainOperands(node: unknown, operator: unknown): unknown[] {
  return isAndOr(node) && node['operator'] === operator
    ? [node['left'], node['right']].flatMap((side) =>
        chainOperands(side, operator),
      )
    : [node];
}

/**
 * Whether `Error.isError(x)`, for the left side `x` of `test`, is known to be
 * false where the result of `test` counts: `Error.isError(x)` is an operand of
 * a `||` chain around `test`, or `!Error.isError(x)` one of a `&&` chain. An
 * operand of `||` counts only where the others are false, and one of `&&` only
 * where they are true.
 */
function isKnownNoError(test: AstNode): boolean {
  for (
    let parent = parentOf(test);
    isNot(parent) || isAndOr(parent);
    parent = parentOf(parent)
  ) {
    if (isNot(parent)) continue;
    const { operator } = parent;
    const known = chainOperands(parent, operator).some((operand) =>
      operator === '&&'
        ? isNot(operand) && isErrorCheck(operand['argument'], test['left'])
        : isErrorCheck(operand, test['left']),
    );
    if (known) return true;
  }
  return false;
}

/**
 * unicorn's `prefer-error-is-error`, which has no option, made safe for the
 * uncaught error of a worker thread. That error passes `x instanceof Error`
 * and the comparison of its toString tag, and not `Error.isError(x)`, so
 * Node's `util.inspect` tests both `Error.isError` and `instanceof`. Where
 * `Error.isError(x)` is known to be false, `x instanceof Error` passes: the
 * rewrite would make it a constant false. Elsewhere the rewrite can change the
 * result, for that error or for one of a `vm` context, which passes
 * `Error.isError(x)` and not the `instanceof`. So unicorn's fix is a suggestion
 * here: the editor offers it, and `--fix` does not apply it.
 */
const rule: Rule.RuleModule = {
  ...community,
  meta: { ...community.meta, fixable: undefined, hasSuggestions: true },
  create: (context) =>
    community.create(
      contextWithReport(context, (finding) => {
        if (
          !('messageId' in finding && 'node' in finding) ||
          !isType(finding.node, 'BinaryExpression')
        ) {
          throw new TypeError(
            'unicorn/prefer-error-is-error reported something other than a comparison with a message id.',
          );
        }
        if (isKnownNoError(finding.node)) return;
        const { fix, ...problem } = finding;
        const { messageId } = problem;
        // unicorn gives no fix where it would remove a comment.
        context.report(
          fix ? { ...problem, suggest: [{ messageId, fix }] } : problem,
        );
      }),
    ),
};

export default rule;
