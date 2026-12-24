import {
  AST_NODE_TYPES,
  ESLintUtils,
  type TSESTree,
} from '@typescript-eslint/utils';

import { eslintRule } from '../authoring/rule-module.ts';
import { nearestPackage } from '../workspace/package-manifest.ts';
import { isErrorScope } from './error-scope.ts';

/** The text of a string literal or of a template with no substitution. */
function literalText(node: TSESTree.Node | undefined): string | undefined {
  if (node?.type === AST_NODE_TYPES.Literal && typeof node.value === 'string') {
    return node.value;
  }
  if (
    node?.type === AST_NODE_TYPES.TemplateLiteral &&
    node.expressions.length === 0
  ) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require the package name of an ErrorScope of @zukhruf/errors to be a literal that equals the name in the package.json of its package',
    },
    schema: [],
    messages: {
      otherPackage:
        "This ErrorScope names the package {{scope}}, but its file is in the package {{name}}. Each key is the scope and the class's name, so the brands take the keys of {{scope}}: its errors and these answer `instanceof` for each other, and a copy of {{name}} with the right scope does not recognize them. Write new ErrorScope('{{name}}') (@zukhruf/errors ADR 0002).",
      notLiteral:
        "The package of this ErrorScope is not a string literal, so nothing can check that it is {{name}}, the package that holds the file. Write new ErrorScope('{{name}}') (@zukhruf/errors ADR 0002).",
      noPackage:
        'No package.json with a name holds this file, so this ErrorScope names no package that a copy of the code can share. Brand errors in a package, and give its scope the package name (@zukhruf/errors ADR 0002).',
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);
    const checker = services.program.getTypeChecker();
    return {
      NewExpression(node: TSESTree.NewExpression) {
        if (
          !isErrorScope(
            checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node)),
          )
        )
          return;
        const own = nearestPackage(context.physicalFilename);
        if (!own) {
          context.report({ node, messageId: 'noPackage' });
          return;
        }
        const [argument] = node.arguments;
        const scope = literalText(argument);
        if (scope === undefined) {
          context.report({
            node: argument ?? node,
            messageId: 'notLiteral',
            data: { name: own.name },
          });
        } else if (scope !== own.name) {
          context.report({
            node: argument ?? node,
            messageId: 'otherPackage',
            data: { scope, name: own.name },
          });
        }
      },
    };
  },
});

export default eslintRule(rule);
