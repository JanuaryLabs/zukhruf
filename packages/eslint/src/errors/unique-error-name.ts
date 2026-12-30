import { ESLintUtils, type TSESTree } from '@typescript-eslint/utils';
import * as ts from 'typescript';

import { eslintRule } from '../authoring/rule-module.ts';
import { nearestPackage } from '../workspace/package-manifest.ts';
import { brandCall, declaredAt } from './error-scope.ts';
import { readOncePerPackage } from './shipped-files.ts';

/** A brand of a name that an earlier brand of the package already took. */
interface Repeat {
  readonly name: string;
  /** The earlier brand. */
  readonly first: ts.CallExpression;
}

/** Each brand of a package whose name an earlier one already took, with that earlier one. */
const packageRepeats = readOncePerPackage((nodes, checker) => {
  const firstByName = new Map<string, ts.CallExpression>();
  const repeats = new Map<ts.CallExpression, Repeat>();
  for (const node of nodes) {
    if (!ts.isCallExpression(node) || !brandCall(node, checker)) continue;
    // The types take only a literal name, so any other argument is skipped.
    const name = node.arguments[1];
    if (!name || !ts.isStringLiteralLike(name)) continue;
    const first = firstByName.get(name.text);
    if (first) repeats.set(node, { name: name.text, first });
    else firstByName.set(name.text, node);
  }
  return repeats;
});

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow two brands of one name in one package with an ErrorScope of @zukhruf/errors: the key of a brand is the package and the name',
    },
    schema: [],
    messages: {
      repeatedName:
        "The package {{package}} already brands the name '{{name}}' in {{file}}:{{line}}. The key of a brand is the package and the name, so two classes with one name answer `instanceof` for each other, in every copy of the package. Give each error class of the package a name of its own (@zukhruf/errors ADR 0002).",
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);
    const own = nearestPackage(context.physicalFilename);
    if (!own) return {};
    return {
      CallExpression(node: TSESTree.CallExpression) {
        const repeat = packageRepeats(services.program, own.root).get(
          services.esTreeNodeToTSNodeMap.get(node),
        );
        if (!repeat) return;
        const { name, first } = repeat;
        context.report({
          node,
          messageId: 'repeatedName',
          data: { package: own.name, name, ...declaredAt(first, own.root) },
        });
      },
    };
  },
});

export default eslintRule(rule);
