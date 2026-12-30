import { ESLintUtils, type TSESTree } from '@typescript-eslint/utils';

import { eslintRule } from '../authoring/rule-module.ts';
import { nearestPackage } from '../workspace/package-manifest.ts';
import { declaredAt, packageScopes } from './error-scope.ts';

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a second ErrorScope of @zukhruf/errors in one package: the package brands each of its error classes with one scope',
    },
    schema: [],
    messages: {
      secondScope:
        'The package {{name}} already declares its ErrorScope in {{file}}:{{line}}. A package declares the prefix of its keys once, in the one literal that zukhruf/no-foreign-error-scope checks. Brand every error class of the package with that one scope (@zukhruf/errors ADR 0002).',
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);
    const own = nearestPackage(context.physicalFilename);
    if (!own) return {};
    return {
      NewExpression(node: TSESTree.NewExpression) {
        const scopes = packageScopes(services.program, own.root);
        const [first] = scopes;
        const scope = services.esTreeNodeToTSNodeMap.get(node);
        if (!first || first === scope || !scopes.includes(scope)) return;
        context.report({
          node,
          messageId: 'secondScope',
          data: { name: own.name, ...declaredAt(first, own.root) },
        });
      },
    };
  },
});

export default eslintRule(rule);
