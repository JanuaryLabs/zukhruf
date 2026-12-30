import { ESLintUtils, type TSESTree } from '@typescript-eslint/utils';
import * as ts from 'typescript';

import { eslintRule } from '../authoring/rule-module.ts';
import { isLeafClass } from './error-scope.ts';

/** The class that `declaration` declares: a class declaration or expression, or a `const` set to a class expression. */
function declaredClass(
  declaration: ts.Declaration,
): ts.ClassLikeDeclaration | undefined {
  if (ts.isClassLike(declaration)) return declaration;
  if (
    ts.isVariableDeclaration(declaration) &&
    declaration.initializer &&
    ts.isClassExpression(declaration.initializer)
  ) {
    return declaration.initializer;
  }
  return undefined;
}

/**
 * The expression that names the class of `extends`: `Leaf`, or `errors.Leaf`
 * through a namespace import, whose name is the part that resolves.
 */
function namedClass(expression: ts.Node): ts.Node {
  return ts.isPropertyAccessExpression(expression)
    ? expression.name
    : expression;
}

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a subclass of a leaf error class, one that an ErrorScope of @zukhruf/errors brands with brand or brandOperational: only an abstract family branded with brandFamily has subclasses',
    },
    schema: [],
    messages: {
      leafSubclass:
        "{{leaf}} is a leaf: its static block brands it with `brand` or `brandOperational` of an ErrorScope, and a leaf is thrown as it is. A subclass keeps the leaf's name and key, so another copy of the package catches its errors as {{leaf}}, and its own `instanceof` holds only in this copy. Throw {{leaf}} itself, or make the base an abstract family with a union `name`, branded with `brandFamily`, and extend that (@zukhruf/errors ADR 0005).",
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);
    const checker = services.program.getTypeChecker();

    /** Whether `declaration` declares a leaf. */
    const isLeaf = (declaration: ts.Declaration) => {
      const declared = declaredClass(declaration);
      return declared !== undefined && isLeafClass(declared, checker);
    };

    const check = (
      node: TSESTree.ClassDeclaration | TSESTree.ClassExpression,
    ) => {
      const { superClass } = node;
      if (!superClass) return;
      const named = checker.getSymbolAtLocation(
        namedClass(services.esTreeNodeToTSNodeMap.get(superClass)),
      );
      const symbol =
        named && named.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(named)
          : named;
      if (!symbol?.declarations?.some(isLeaf)) return;
      context.report({
        node: superClass,
        messageId: 'leafSubclass',
        data: { leaf: context.sourceCode.getText(superClass) },
      });
    };

    return { ClassDeclaration: check, ClassExpression: check };
  },
});

export default eslintRule(rule);
