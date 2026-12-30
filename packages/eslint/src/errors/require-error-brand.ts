import {
  AST_NODE_TYPES,
  ESLintUtils,
  type TSESTree,
} from '@typescript-eslint/utils';
import * as ts from 'typescript';

import { eslintRule } from '../authoring/rule-module.ts';
import { nearestPackage } from '../workspace/package-manifest.ts';
import { classBrand, declaredAt, packageScopes } from './error-scope.ts';
import { isShipped } from './shipped-files.ts';

/** Whether `type` is the `Error` of TypeScript's lib, or a class or an interface that extends it, in any package. */
function isError(type: ts.Type, program: ts.Program): boolean {
  if (type.isIntersection()) {
    return type.types.some((part) => isError(part, program));
  }
  const symbol = type.getSymbol();
  if (!symbol) return false;
  if (
    symbol.name === 'Error' &&
    symbol.declarations?.some((declaration) =>
      program.isSourceFileDefaultLibrary(declaration.getSourceFile()),
    )
  ) {
    return true;
  }
  // A generic base is a reference to its class, and the class has the bases.
  const declared = program.getTypeChecker().getDeclaredTypeOfSymbol(symbol);
  return (
    declared.getBaseTypes()?.some((base) => isError(base, program)) ?? false
  );
}

/** The name that code calls the class by: its own, or that of the `const` it is set to. */
function className(
  node: TSESTree.ClassDeclaration | TSESTree.ClassExpression,
): string | undefined {
  if (node.id) return node.id.name;
  const { parent } = node;
  return parent.type === AST_NODE_TYPES.VariableDeclarator &&
    parent.id.type === AST_NODE_TYPES.Identifier
    ? parent.id.name
    : undefined;
}

/** The name of the variable that holds `scope`. */
function scopeName(scope: ts.NewExpression): string | undefined {
  const { parent } = scope;
  return ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)
    ? parent.name.text
    : undefined;
}

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require each error class of a package with an ErrorScope of @zukhruf/errors to brand itself with that scope in a static block',
    },
    schema: [],
    messages: {
      missingBrand:
        "Add `static { {{scope}}.{{brand}}(this, '{{name}}'); }` to the error class {{name}}, with the ErrorScope that {{file}}:{{line}} constructs. Without a brand, `instanceof {{name}}` does not know an error of another copy of {{package}}. Brand a class that is thrown with `brand`, or with `brandOperational` when a person can fix what stopped the program, and an abstract class that has subclasses with `brandFamily` (@zukhruf/errors ADR 0003).",
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);
    const { program } = services;
    const own = nearestPackage(context.physicalFilename);
    if (!own || !isShipped(context.physicalFilename)) return {};

    // TypeScript keeps its own answer, `NodeFlags.Ambient`, out of its public types.
    const isAmbient = (
      node: TSESTree.ClassDeclaration | TSESTree.ClassExpression,
    ): boolean =>
      node.declare ||
      services.esTreeNodeToTSNodeMap.get(node).getSourceFile()
        .isDeclarationFile ||
      context.sourceCode
        .getAncestors(node)
        .some(
          (ancestor) =>
            ancestor.type === AST_NODE_TYPES.TSModuleDeclaration &&
            ancestor.declare,
        );

    const check = (
      node: TSESTree.ClassDeclaration | TSESTree.ClassExpression,
    ) => {
      // An ambient class can have no static block: the code that it describes has the brand.
      if (!node.superClass || isAmbient(node)) return;
      const [scope] = packageScopes(program, own.root);
      if (!scope) return;
      const checker = program.getTypeChecker();
      const declared = services.esTreeNodeToTSNodeMap.get(node);
      const symbol = checker.getTypeAtLocation(declared).getSymbol();
      if (
        !symbol ||
        !isError(checker.getDeclaredTypeOfSymbol(symbol), program) ||
        classBrand(declared, checker)
      ) {
        return;
      }
      context.report({
        node: node.id ?? node.superClass,
        messageId: 'missingBrand',
        data: {
          name: className(node) ?? '<name>',
          brand: node.abstract ? 'brandFamily' : 'brand',
          scope: scopeName(scope) ?? '<scope>',
          package: own.name,
          ...declaredAt(scope, own.root),
        },
      });
    };

    return { ClassDeclaration: check, ClassExpression: check };
  },
});

export default eslintRule(rule);
