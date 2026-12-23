import type { Rule, Scope } from 'eslint';

import { isRecord } from '../unknown-values.ts';

/** An AST node whose fields are read one by one, each narrowed where it is read. */
export type AstNode = Rule.Node & Record<string, unknown>;

export function isAstNode(value: unknown): value is AstNode {
  return isRecord(value) && typeof value['type'] === 'string';
}

export function isType(value: unknown, type: string): value is AstNode {
  return isAstNode(value) && value['type'] === type;
}

export function identifierName(value: unknown): string | undefined {
  return isType(value, 'Identifier') && typeof value['name'] === 'string'
    ? value['name']
    : undefined;
}

/** The variable that `identifier` reads or writes, when this file declares it. */
export function resolvedVariable(
  context: Rule.RuleContext,
  identifier: AstNode,
): Scope.Variable | undefined {
  return (
    context.sourceCode
      .getScope(identifier)
      .references.find((reference) => reference.identifier === identifier)
      ?.resolved ?? undefined
  );
}

/** The identifiers under the global `scope` that read the global `name`, unless a local binding shadows it. */
export function globalReferences(scope: Scope.Scope, name: string): AstNode[] {
  const declared = scope.set.get(name);
  if (declared?.defs.length) return [];
  const references =
    declared?.references ??
    scope.through.filter(({ identifier }) => identifier.name === name);
  return references
    .map(({ identifier }) => identifier)
    .filter((identifier) => isAstNode(identifier));
}

export function parentOf(node: AstNode): AstNode | undefined {
  const parent = node['parent'];
  return isAstNode(parent) ? parent : undefined;
}

/** Whether `parent` is a member read from `object`: `object.member`. */
export function isMemberOf(
  parent: unknown,
  object: AstNode,
): parent is AstNode {
  return isType(parent, 'MemberExpression') && parent['object'] === object;
}

/** Whether `member` is the target of a write, such as `Date.now = …`. */
export function isAssignedTo(member: AstNode): boolean {
  const use = parentOf(member);
  return (
    isType(use, 'AssignmentExpression') &&
    use['operator'] === '=' &&
    use['left'] === member
  );
}

/** The name of a member: `a.name` or `a['name']`. */
export function propertyName(member: AstNode): string | undefined {
  const property = member['property'];
  if (member['computed'] === true)
    return isType(property, 'Literal') && typeof property['value'] === 'string'
      ? property['value']
      : undefined;
  return identifierName(property);
}

export function argumentsOf(call: AstNode): unknown[] {
  const args: unknown = call['arguments'];
  return Array.isArray(args) ? args : [];
}
