import {
  ASTUtils,
  AST_NODE_TYPES,
  ESLintUtils,
  TSESLint,
  type TSESTree,
} from '@typescript-eslint/utils';

import { eslintRule } from '../authoring/rule-module.ts';
import { isLeafClass } from './error-scope.ts';

/** The constructor that calls `super(…)` with `node`: only a constructor, or an arrow function in it, can. */
function superConstructor(
  node: TSESTree.CallExpression,
): TSESTree.MethodDefinition | undefined {
  let current: TSESTree.Node | undefined = node.parent;
  while (current && current.type !== AST_NODE_TYPES.MethodDefinition) {
    current = current.parent;
  }
  return current;
}

/** The expression that `node` is without what only the types read: `message as string` and `message!` are `message`. */
function withoutTypeSyntax(node: TSESTree.Expression): TSESTree.Expression {
  switch (node.type) {
    case AST_NODE_TYPES.TSAsExpression:
    case AST_NODE_TYPES.TSNonNullExpression:
    case AST_NODE_TYPES.TSSatisfiesExpression:
    case AST_NODE_TYPES.TSTypeAssertion:
      return withoutTypeSyntax(node.expression);
    default:
      return node;
  }
}

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a leaf error class, one that an ErrorScope of @zukhruf/errors brands with brand or brandOperational, whose constructor takes its message as a parameter',
    },
    schema: [],
    messages: {
      messageParameter:
        'Write the sentence of this error class in its constructor, and take the facts that it names as parameters: here the caller writes it, in `{{parameter}}`. An error class names one situation with one next step, so when the callers write different sentences, declare one class for each situation.',
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);
    const checker = services.program.getTypeChecker();

    /**
     * The argument of `call` that becomes the message: the one for the
     * parameter `message` of the base, which is the first of `Error` and the
     * second of `AggregateError`. A spread before that place fills it too.
     */
    const messageArgument = (call: TSESTree.CallExpression) => {
      const place = checker
        .getResolvedSignature(services.esTreeNodeToTSNodeMap.get(call))
        ?.getParameters()
        .findIndex(({ name }) => name === 'message');
      if (place === undefined || place === -1) return undefined;
      const before = call.arguments.slice(0, place + 1);
      const spread = before.find(
        (argument) => argument.type === AST_NODE_TYPES.SpreadElement,
      );
      return spread?.argument ?? call.arguments[place];
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        if (node.callee.type !== AST_NODE_TYPES.Super) return;
        const method = superConstructor(node);
        const declaring = method?.parent.parent;
        if (
          !method ||
          !declaring ||
          !isLeafClass(services.esTreeNodeToTSNodeMap.get(declaring), checker)
        ) {
          return;
        }
        const argument = messageArgument(node);
        if (!argument || argument.type === AST_NODE_TYPES.SpreadElement) return;
        const value = withoutTypeSyntax(argument);
        if (value.type !== AST_NODE_TYPES.Identifier) return;
        const isOwnParameter = ASTUtils.findVariable(
          context.sourceCode.getScope(value),
          value,
        )?.defs.some(
          (definition) =>
            definition.type === TSESLint.Scope.DefinitionType.Parameter &&
            definition.node === method.value,
        );
        if (!isOwnParameter) return;
        context.report({
          node: argument,
          messageId: 'messageParameter',
          data: { parameter: value.name },
        });
      },
    };
  },
});

export default eslintRule(rule);
