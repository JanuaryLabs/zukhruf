import type { Rule, Scope } from 'eslint';

import { identifierName, isAstNode, isType } from '../authoring/ast.ts';

/** The calls that read the scope of the running test or Act. */
const SCOPE_READS = new Set(['getStore', 'getTestContext']);

const FUNCTIONS = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

function isFunction(node: unknown): boolean {
  return isAstNode(node) && FUNCTIONS.has(node.type);
}

/** `x as T`, `x!`, `x satisfies T`, `<T>x` and `a?.b`: the expression inside. */
export function unwrap(node: unknown): unknown {
  let inner = node;
  while (
    isType(inner, 'TSAsExpression') ||
    isType(inner, 'TSNonNullExpression') ||
    isType(inner, 'TSSatisfiesExpression') ||
    isType(inner, 'TSTypeAssertion') ||
    isType(inner, 'ChainExpression')
  ) {
    inner = inner['expression'];
  }
  return inner;
}

/** The variable that `identifier` reads; `null` for a global, none when no reference is found. */
export function referencedVariable(
  context: Rule.RuleContext,
  identifier: Rule.Node,
): Scope.Variable | null | undefined {
  return context.sourceCode
    .getScope(identifier)
    .references.find((reference) => reference.identifier === identifier)
    ?.resolved;
}

/** `store.getStore()`, `getTestContext()` and `test.getTestContext()`. */
function isScopeRead(node: unknown): boolean {
  if (!isType(node, 'CallExpression')) return false;
  const callee = unwrap(node['callee']);
  const name = isType(callee, 'MemberExpression')
    ? identifierName(callee['property'])
    : identifierName(callee);
  return SCOPE_READS.has(name ?? '');
}

/**
 * Whether the replacements that a test writes reach only the test that
 * installs them: each new value is a function (or an object of functions, or
 * the call of a function of this file that returns one) that reads
 * `getStore()` of an AsyncLocalStorage or node:test's `getTestContext()`, so
 * each call answers with the fake of the scope it runs in. A replacement with
 * no value (a delete, a mock of node:test) never is.
 */
export function dispatchesByScope(
  context: Rule.RuleContext,
  values: readonly unknown[],
): boolean {
  // A node in progress reads as false, so a recursive function ends.
  const known = new Map<unknown, boolean>();

  /** The function declared in this file that `callee` names. */
  const localFunction = (callee: unknown): unknown => {
    if (!isType(callee, 'Identifier')) return undefined;
    const variable = referencedVariable(context, callee);
    const definition = variable?.defs[0];
    if (definition === undefined) return undefined;
    if (definition.type === 'FunctionName') return definition.node;
    return definition.type === 'Variable' && isFunction(definition.node.init)
      ? definition.node.init
      : undefined;
  };

  const readsScope = (node: unknown): boolean => {
    if (!isAstNode(node)) return false;
    const cached = known.get(node);
    if (cached !== undefined) return cached;
    known.set(node, false);
    const reads =
      isScopeRead(node) ||
      (isType(node, 'CallExpression') &&
        readsScope(localFunction(node['callee']))) ||
      (context.sourceCode.visitorKeys[node.type] ?? []).some((key) => {
        const child = node[key];
        return Array.isArray(child)
          ? child.some(readsScope)
          : readsScope(child);
      });
    known.set(node, reads);
    return reads;
  };

  const isScoped = (value: unknown): boolean => {
    const node = unwrap(value);
    if (isFunction(node)) return readsScope(node);
    if (isType(node, 'ObjectExpression')) {
      const properties = node['properties'];
      return (
        Array.isArray(properties) &&
        properties.length > 0 &&
        properties.every(
          (property) =>
            isType(property, 'Property') && isScoped(property['value']),
        )
      );
    }
    if (isType(node, 'Identifier')) {
      const declared = localFunction(node);
      return declared !== undefined && readsScope(declared);
    }
    return isType(node, 'CallExpression') && readsScope(node);
  };

  return values.length > 0 && values.every(isScoped);
}
