import type { Rule } from 'eslint';

import {
  type AstNode,
  argumentsOf,
  identifierName,
  importOf,
  isAstNode,
  isType,
  parentOf,
  propertyName,
  resolvedVariable,
  unwrap,
} from '../authoring/ast.ts';
import { entriesAt } from '../unknown-values.ts';

/** The one module that exports validate and openapi; the root of @sdk-it/hono exports neither. */
const MODULE = '@sdk-it/hono/runtime';
const VALIDATORS = new Set<string | undefined>(['validate', 'openapi']);
const SOURCES = new Set(['params', 'query', 'queries', 'headers', 'body']);

/** The name of a property key that is an identifier or a string literal. */
function writtenKey(property: AstNode): string | undefined {
  if (property['computed'] === true) return undefined;
  const key = property['key'];
  return isType(key, 'Literal') && typeof key['value'] === 'string'
    ? key['value']
    : identifierName(key);
}

/** The target of `target = fallback` in a parameter or a pattern. */
function withoutDefault(node: unknown): unknown {
  return isType(node, 'AssignmentPattern') ? node['left'] : node;
}

/** The function that a `return` leaves. */
function functionAround(statement: AstNode): AstNode | undefined {
  let node = parentOf(statement);
  while (
    node !== undefined &&
    !isType(node, 'ArrowFunctionExpression') &&
    !isType(node, 'FunctionExpression') &&
    !isType(node, 'FunctionDeclaration')
  ) {
    node = parentOf(node);
  }
  return node;
}

/** The `select` values in the fields of the object that a selector returns. */
function selectsIn(fields: AstNode): AstNode[] {
  return entriesAt(fields, 'properties')
    .map((field) =>
      isType(field, 'Property') ? unwrap(field['value']) : undefined,
    )
    .filter((field) => isType(field, 'ObjectExpression'))
    .map(
      (field) =>
        entriesAt(field, 'properties')
          .filter((part) => isType(part, 'Property'))
          .find((part) => writtenKey(part) === 'select')?.['value'],
    )
    .filter((select) => isAstNode(select));
}

/**
 * The analyzer of `@sdk-it/generic` documents a field by the one value that its
 * `select` reads, and refuses every other select (`toSelectors`), but only when
 * it generates the OpenAPI document. The rule accepts the same reads at edit
 * time, in every validate() call: also in a route that the analyzer does not
 * read (a private one, a call outside a route, a selector with a block body),
 * so a select is written in one way. It does not check that the name in
 * `payload.query[name]` has one string literal type, which needs types, nor
 * the shape of the field around the select.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        "Require the select of a validate() field of @sdk-it/hono/runtime to read one value of the selector's parameter, or its whole body",
    },
    schema: [],
    messages: {
      wholeSource:
        'This select reads the whole {{source}} source, and only the body is selected whole. Select one of its values: payload.{{source}}.<name>.',
      unknownSource:
        'The payload has no source {{source}}. Read params, query, queries, headers or body, such as payload.query.<name>.',
      notPayloadRead:
        "This select is not a read of the selector's parameter. sdk-it documents only such a read, and a select that is undefined reads nothing at run time. Select payload.<source>.<name>, payload.<source>['<name>'] or payload.body, on the parameter or on a source destructured from it (({ query }) => …).",
    },
  },
  create(context) {
    function isValidatorCall(call: AstNode): boolean {
      const callee = unwrap(call['callee']);
      const member = isType(callee, 'MemberExpression') ? callee : undefined;
      const name = member ? unwrap(member['object']) : callee;
      if (!isType(name, 'Identifier')) return false;
      const binding = importOf(context, name);
      if (binding?.source !== MODULE) return false;
      return member
        ? binding.imported === '*' && VALIDATORS.has(propertyName(member))
        : VALIDATORS.has(binding.imported);
    }

    function isSelector(node: AstNode | undefined): node is AstNode {
      if (!isType(node, 'ArrowFunctionExpression')) return false;
      const call = parentOf(node);
      if (!isType(call, 'CallExpression')) return false;
      const args = argumentsOf(call);
      return args[args.length === 2 ? 1 : 0] === node && isValidatorCall(call);
    }

    /**
     * The source that `expression` reads: `<payload>.<source>`, or a binding
     * destructured from the parameter under the key `<source>`.
     */
    function sourceOf(
      expression: unknown,
      selector: AstNode,
    ): string | undefined {
      const read = unwrap(expression);
      const member = isType(read, 'MemberExpression') ? read : undefined;
      const name = member ? unwrap(member['object']) : read;
      if (!isType(name, 'Identifier')) return undefined;
      const binding: unknown = resolvedVariable(context, name)?.defs[0]?.name;
      if (binding === undefined) return undefined;
      const parameter = withoutDefault(entriesAt(selector, 'params')[0]);
      if (member) {
        return binding === parameter && member['computed'] !== true
          ? identifierName(member['property'])
          : undefined;
      }
      if (!isType(parameter, 'ObjectPattern')) return undefined;
      const destructured = entriesAt(parameter, 'properties')
        .filter((property) => isType(property, 'Property'))
        .find((property) => withoutDefault(property['value']) === binding);
      return destructured && writtenKey(destructured);
    }

    function check(node: AstNode, selector: AstNode): void {
      const select = unwrap(node);
      const whole = sourceOf(select, selector);
      if (whole === 'body') return;
      const source =
        whole ??
        (isType(select, 'MemberExpression')
          ? sourceOf(select['object'], selector)
          : undefined);
      if (source === undefined) {
        context.report({ node, messageId: 'notPayloadRead' });
      } else if (!SOURCES.has(source)) {
        context.report({ node, messageId: 'unknownSource', data: { source } });
      } else if (whole !== undefined) {
        context.report({ node, messageId: 'wholeSource', data: { source } });
      }
    }

    function checkReturned(value: unknown, owner: AstNode | undefined): void {
      if (!isType(value, 'ObjectExpression') || !isSelector(owner)) return;
      for (const select of selectsIn(value)) check(select, owner);
    }

    return {
      ArrowFunctionExpression(node) {
        if (isAstNode(node)) checkReturned(node.body, node);
      },
      ReturnStatement(node) {
        if (isAstNode(node)) checkReturned(node.argument, functionAround(node));
      },
    };
  },
};

export default rule;
