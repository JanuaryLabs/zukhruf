import {
  AST_NODE_TYPES,
  ESLintUtils,
  type TSESTree,
} from '@typescript-eslint/utils';

import { eslintRule } from '../authoring/rule-module.ts';

type Signature =
  | TSESTree.TSMethodSignature
  | TSESTree.TSFunctionType
  | TSESTree.TSCallSignatureDeclaration;

const isSignature = (node: TSESTree.Node): node is Signature =>
  node.type === AST_NODE_TYPES.TSMethodSignature ||
  node.type === AST_NODE_TYPES.TSFunctionType ||
  node.type === AST_NODE_TYPES.TSCallSignatureDeclaration;

/** Where a signature's type parameter appears: in its response, and in what a callback of it returns. */
interface Uses {
  response: boolean;
  passedThrough: boolean;
}

/**
 * Whether `reference`, owned by `owner`, is in what a callback of `owner`
 * returns: its nearest signature is a function type that is the type of a
 * required parameter of `owner`, and it is in that function type's return
 * type. A signature nested in that return type takes inputs of its own, so a
 * reference inside it does not count.
 */
function isPassedThrough(
  owner: Signature,
  ancestors: readonly TSESTree.Node[],
): boolean {
  const callback = ancestors.findLast(isSignature);
  if (
    callback?.type !== AST_NODE_TYPES.TSFunctionType ||
    callback === owner ||
    !callback.returnType ||
    !ancestors.includes(callback.returnType)
  )
    return false;
  const annotation = callback.parent;
  const parameter = annotation.parent;
  return (
    annotation.type === AST_NODE_TYPES.TSTypeAnnotation &&
    parameter?.type === AST_NODE_TYPES.Identifier &&
    !parameter.optional &&
    owner.params.some((each) => each === parameter)
  );
}

/**
 * A port the host implements (a requester, a store) returns `unknown`, and
 * each consumer narrows it where it reads it. A generic response forces every
 * test stub to assert into T or to return `any`. A type parameter that only
 * the inputs use, such as the rows of a callback, is not a response.
 *
 * A pass-through generic passes: when the type parameter also appears in what
 * a required callback parameter returns, as in
 * `transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T>`, a stub gets its
 * T from that callback (`(work) => work(fakeTx)`) and asserts nothing. The
 * rule reads syntax only: a T that only an input of another type carries,
 * such as `read<T>(schema: Schema<T>): T`, is still reported, since the rule
 * cannot tell whether `Schema<T>` gives a T or only takes one.
 */
const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow ports (interfaces and function types) whose methods are generic in their response, unless a callback parameter gives that response',
    },
    schema: [],
    messages: {
      matched:
        'A port must not be generic in its response. Return unknown and narrow at the call site.',
    },
  },
  create(context) {
    const uses = new Map<Signature, Map<string, Uses>>();
    return {
      ':matches(TSInterfaceDeclaration, TSTypeAliasDeclaration) TSTypeReference'(
        reference: TSESTree.TSTypeReference,
      ) {
        if (reference.typeName.type !== AST_NODE_TYPES.Identifier) return;
        const { name } = reference.typeName;
        const ancestors = context.sourceCode.getAncestors(reference);
        // The nearest signature that declares the name owns the reference.
        const owner = ancestors.findLast(
          (node): node is Signature =>
            isSignature(node) &&
            node.typeParameters?.params.some(
              (parameter) => parameter.name.name === name,
            ) === true,
        );
        if (owner === undefined) return;
        const byName = uses.get(owner) ?? new Map<string, Uses>();
        uses.set(owner, byName);
        const use = byName.get(name) ?? {
          response: false,
          passedThrough: false,
        };
        byName.set(name, use);
        if (owner.returnType && ancestors.includes(owner.returnType))
          use.response = true;
        else if (isPassedThrough(owner, ancestors)) use.passedThrough = true;
      },
      'Program:exit'() {
        for (const [owner, byName] of uses)
          if (
            byName
              .values()
              .some(({ response, passedThrough }) => response && !passedThrough)
          )
            context.report({ node: owner, messageId: 'matched' });
      },
    };
  },
});

export default eslintRule(rule);
