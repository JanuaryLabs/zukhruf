import {
  AST_NODE_TYPES,
  ESLintUtils,
  type TSESTree,
} from '@typescript-eslint/utils';

import { eslintRule } from '../authoring/rule-module.ts';

/**
 * `export * as Name from './x.ts'` makes the types of a module public only as
 * members of `Name`, and so does an export of the binding of `import * as Name`.
 * API Extractor counts such a type as exported, so its `ae-forgotten-export`
 * does not report it. `export * from './x.ts'` passes: it exports each type by
 * its own name. `export { Name } from './x.ts'` passes too: only `./x.ts` tells
 * that `Name` is a namespace, and the rule reports it there.
 */
const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow the export of a module as a namespace, by `export * as Name` or by an export of a namespace import',
    },
    schema: [],
    messages: {
      namespaceExport:
        "Do not export a module as a namespace. Its types are then public only as `Name.Type`, and a consumer that does not import the namespace cannot name them in its own declarations (TS2883). Export the names themselves: `export type { Container } from './engine-api.ts'`.",
    },
  },
  create(context) {
    const report = (node: TSESTree.Node) => {
      context.report({ node, messageId: 'namespaceExport' });
    };

    return {
      'ExportAllDeclaration[exported]': report,
      ImportNamespaceSpecifier(specifier) {
        for (const { references } of context.sourceCode.getDeclaredVariables(
          specifier,
        )) {
          for (const { identifier } of references) {
            const use = identifier.parent;
            if (
              use.type === AST_NODE_TYPES.ExportSpecifier ||
              use.type === AST_NODE_TYPES.ExportDefaultDeclaration
            ) {
              report(use);
            }
          }
        }
      },
    };
  },
});

export default eslintRule(rule);
