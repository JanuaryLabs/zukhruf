import { ASTUtils, type TSESTree } from '@typescript-eslint/utils';
import type { Rule, Scope } from 'eslint';

import { entriesAt, isRecord } from '../unknown-values.ts';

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

/**
 * The import that `identifier` reads: the module it names, and the name it
 * imports (`*` for a namespace or `import x = require('m')`, `default` for a
 * default import). `import x = N.f` names no module.
 */
export function importOf(
  context: Rule.RuleContext,
  identifier: AstNode,
): { source: string; imported: string } | undefined {
  const definition = resolvedVariable(context, identifier)?.defs[0];
  if (definition?.type !== 'ImportBinding') return undefined;
  // The types of ESLint do not have this node of TypeScript.
  const binding: unknown = definition.node;
  if (isType(binding, 'TSImportEqualsDeclaration')) {
    const module = binding['moduleReference'];
    const required = isType(module, 'TSExternalModuleReference')
      ? module['expression']
      : undefined;
    return isType(required, 'Literal') && typeof required['value'] === 'string'
      ? { source: required['value'], imported: '*' }
      : undefined;
  }
  const source = definition.parent.source.value;
  if (typeof source !== 'string') return undefined;
  const specifier = definition.node;
  if (specifier.type === 'ImportNamespaceSpecifier') {
    return { source, imported: '*' };
  }
  if (specifier.type === 'ImportDefaultSpecifier') {
    return { source, imported: 'default' };
  }
  const imported = specifier.imported;
  return {
    source,
    imported:
      imported.type === 'Identifier' ? imported.name : String(imported.value),
  };
}

/** The names of the module that exports Node's `process`. */
export const PROCESS_MODULES: ReadonlySet<unknown> = new Set([
  'process',
  'node:process',
]);

/** Whether `node` names Node's `process`: the global, or the default or namespace import of its module. */
export function isNodeProcess(
  context: Rule.RuleContext,
  node: unknown,
): boolean {
  if (!isType(node, 'Identifier')) return false;
  const imported = importOf(context, node);
  if (imported !== undefined) {
    return (
      PROCESS_MODULES.has(imported.source) &&
      (imported.imported === 'default' || imported.imported === '*')
    );
  }
  return (
    identifierName(node) === 'process' &&
    (resolvedVariable(context, node)?.defs ?? []).length === 0
  );
}

/** The identifiers under the global `scope` that read the global `name`, unless a local binding shadows it. */
export function globalReferences(scope: Scope.Scope, name: string): AstNode[] {
  const declared = scope.set.get(name);
  if (declared !== undefined && declared.defs.length > 0) return [];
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

/** ESLint and typescript-eslint type the same node with their own types. */
function isMemberExpression(node: unknown): node is TSESTree.MemberExpression {
  return isType(node, 'MemberExpression');
}

/**
 * The name of a member that the source fixes: `a.name`, `a['name']`, `a[0]` or
 * a template without a variable part. None for `a[name]`, whose name is the
 * value of a variable.
 */
export function propertyName(
  member: AstNode | TSESTree.MemberExpression,
): string | undefined {
  return isMemberExpression(member)
    ? (ASTUtils.getPropertyName(member) ?? undefined)
    : undefined;
}

export function argumentsOf(call: AstNode): unknown[] {
  return entriesAt(call, 'arguments');
}
