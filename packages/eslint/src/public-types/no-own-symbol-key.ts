import { ESLintUtils, type TSESTree } from '@typescript-eslint/utils';
import { isUniqueESSymbolType } from 'ts-api-utils';
import type ts from 'typescript';

import { eslintRule } from '../authoring/rule-module.ts';
import { nearestPackage } from '../workspace/package-manifest.ts';

/** A member of a class, an interface or an object type. */
type Member =
  | TSESTree.AccessorProperty
  | TSESTree.MethodDefinition
  | TSESTree.PropertyDefinition
  | TSESTree.TSAbstractAccessorProperty
  | TSESTree.TSAbstractMethodDefinition
  | TSESTree.TSAbstractPropertyDefinition
  | TSESTree.TSMethodSignature
  | TSESTree.TSPropertySignature;

/**
 * API Extractor skips a symbol on purpose, so its `ae-forgotten-export` does
 * not report a key that is one. The key of an object literal is not checked:
 * it is a value, and a value can hold a mark that its type does not state. A
 * `private` member is not checked: a spread, a mapped copy and a `keyof` leave
 * it out, so it does not reach a consumer.
 */
const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a member of a type whose key is a unique symbol that neither TypeScript nor an @types package declares',
    },
    schema: [],
    messages: {
      ownSymbolKey:
        'The key [{{key}}] is a unique symbol that neither TypeScript nor an @types package declares. When TypeScript writes this type into the declarations of a consumer (a spread, a mapped copy, a keyof), it cannot write the key: the build of the consumer fails (TS4023, TS2527), or its .d.ts is broken. If the type must state the information, give the member a string name and let the value hold it. If only this copy of the module reads it, keep it in a #private field. If other copies of the module read it, as with Symbol.for, make it a private member, or let the value hold it and leave it out of the type. A well-known symbol, such as Symbol.asyncDispose, is permitted.',
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);

    const declaredByPlatform = (declaration: ts.Declaration): boolean => {
      const file = declaration.getSourceFile();
      return (
        services.program.isSourceFileDefaultLibrary(file) ||
        nearestPackage(file.fileName)?.name.startsWith('@types/') === true
      );
    };

    return {
      ':matches(AccessorProperty, MethodDefinition, PropertyDefinition, TSAbstractAccessorProperty, TSAbstractMethodDefinition, TSAbstractPropertyDefinition, TSMethodSignature, TSPropertySignature)[computed=true]:not([accessibility="private"])'({
        key,
      }: Member) {
        const type = services.getTypeAtLocation(key);
        if (
          !isUniqueESSymbolType(type) ||
          type.symbol.declarations?.some(declaredByPlatform) === true
        ) {
          return;
        }
        context.report({
          node: key,
          messageId: 'ownSymbolKey',
          data: { key: context.sourceCode.getText(key) },
        });
      },
    };
  },
});

export default eslintRule(rule);
