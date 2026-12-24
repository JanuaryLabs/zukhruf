import {
  AST_NODE_TYPES,
  ESLintUtils,
  type TSESTree,
} from '@typescript-eslint/utils';
import {
  isIntrinsicNullType,
  isIntrinsicUndefinedType,
  isSignatureDeclaration,
  isThenableType,
  isTypeReference,
  unionConstituents,
} from 'ts-api-utils';
import type ts from 'typescript';

import { eslintRule } from '../authoring/rule-module.ts';

type StaticFunction =
  | TSESTree.MethodDefinition
  | (TSESTree.PropertyDefinition & {
      value: TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression;
    });

type MessageId =
  'asyncStatic' | 'formatByName' | 'staticHelper' | 'notOwnValue';

/** `from` or `parse` and then a new word, such as `fromTrec` or `parse_json`. */
const FORMAT_BY_NAME = /^(?:from|parse)[^a-z]/;

/** `Symbol.hasInstance` and the other well-known symbols: the language picks these names. */
function wellKnownSymbol(key: TSESTree.Node): boolean {
  return (
    key.type === AST_NODE_TYPES.MemberExpression &&
    key.object.type === AST_NODE_TYPES.Identifier &&
    key.object.name === 'Symbol'
  );
}

/**
 * The name that the class chose, or no name when a computed key holds an
 * expression: such a member cannot be `from` or `parse`.
 */
function chosenName(member: StaticFunction): string | undefined {
  const { key } = member;
  if (
    key.type === AST_NODE_TYPES.Identifier ||
    key.type === AST_NODE_TYPES.PrivateIdentifier
  ) {
    return key.name;
  }
  if (key.type === AST_NODE_TYPES.Literal) return String(key.value);
  return undefined;
}

/** Whether `type` is the instance type of the class `own`, with any type arguments. */
function ownInstance(type: ts.Type, own: ts.Type): boolean {
  return type === own || (isTypeReference(type) && type.target === own);
}

/**
 * Node ships pure conversions as statics (Array.from, URL.parse,
 * Temporal.PlainDate.from), and the work that opens a resource as factory
 * functions (fs.promises.open, net.createServer). So the rule allows one
 * shape: a synchronous static `from` or `parse` that returns its own class, or
 * its own class or `null` or `undefined`, as `URL.parse` gives `null`. Each
 * other static method, and each static field that holds a function, is
 * reported with the replacement of its kind; the first kind that matches is
 * reported.
 * Constants, static blocks, members with a well-known symbol key, overload
 * signatures and `declare` members are not checked.
 */
const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Disallow a static method, except a synchronous from or parse that returns its own class',
    },
    schema: [],
    messages: {
      asyncStatic:
        'Do not make an async static method. A static method that gives a Promise opens an object that the constructor cannot give. Export a factory function that gives the opened object, with a name for its act, such as openPostgresStore(options). Node does this with fs.promises.open(path), which gives a FileHandle. This rule is a warning now, and it becomes an error soon.',
      formatByName:
        'Do not select a format with the name of a static method, such as fromTrec or parseJson. Make an object for each format (a Strategy) that has the instance methods parse and stringify, as JSON has, and give that object to the caller. This rule is a warning now, and it becomes an error soon.',
      staticHelper:
        'Do not keep a helper on a class as a static method. Move it to the object that owns the data, as an instance method, or make it a module function. Only a static from or parse that converts a value into its own class is permitted. This rule is a warning now, and it becomes an error soon.',
      notOwnValue:
        'A static from or parse is a conversion, and a conversion gives its own class. This one gives a different type. Make it give its own class (or its own class or null or undefined, as URL.parse gives null), or make it a module function or a method of the type that it gives. This rule is a warning now, and it becomes an error soon.',
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);
    const checker = services.program.getTypeChecker();

    const returnType = (declaration: ts.Node): ts.Type => {
      if (!isSignatureDeclaration(declaration)) {
        throw new Error('A static function has no signature declaration.');
      }
      const signature = checker.getSignatureFromDeclaration(declaration);
      if (!signature) {
        throw new Error('TypeScript gave no signature for a static function.');
      }
      return checker.getReturnTypeOfSignature(signature);
    };

    /** Whether every type that `returns` can be, apart from `null` and `undefined`, is the class around `member`. */
    const returnsOwnClass = (member: StaticFunction, returns: ts.Type) => {
      const classSymbol = checker
        .getTypeAtLocation(
          services.esTreeNodeToTSNodeMap.get(member.parent.parent),
        )
        .getSymbol();
      if (!classSymbol)
        throw new Error('TypeScript gave no symbol for a class.');
      const own = checker.getDeclaredTypeOfSymbol(classSymbol);
      const parts = unionConstituents(returns).filter(
        (part) => !isIntrinsicNullType(part) && !isIntrinsicUndefinedType(part),
      );
      return parts.length > 0 && parts.every((part) => ownInstance(part, own));
    };

    const check = (member: StaticFunction) => {
      if (member.computed && wellKnownSymbol(member.key)) return;
      const declaration = services.esTreeNodeToTSNodeMap.get(
        member.type === AST_NODE_TYPES.MethodDefinition ? member : member.value,
      );
      const returns = returnType(declaration);
      const name = chosenName(member);
      const violation = (): MessageId | undefined => {
        if (
          member.value.async ||
          isThenableType(checker, declaration, returns)
        ) {
          return 'asyncStatic';
        }
        if (name !== undefined && FORMAT_BY_NAME.test(name)) {
          return 'formatByName';
        }
        if (
          (name !== 'from' && name !== 'parse') ||
          (member.type === AST_NODE_TYPES.MethodDefinition &&
            member.kind !== 'method')
        ) {
          return 'staticHelper';
        }
        if (!returnsOwnClass(member, returns)) return 'notOwnValue';
        return undefined;
      };
      const messageId = violation();
      if (messageId) context.report({ node: member.key, messageId });
    };

    return {
      'MethodDefinition[static=true]'(node: TSESTree.MethodDefinition) {
        // An overload signature has no body; the implementation is reported.
        if (node.value.type === AST_NODE_TYPES.TSEmptyBodyFunctionExpression)
          return;
        check(node);
      },
      // A `declare` field has no value, so it is never checked.
      'PropertyDefinition[static=true]'(node: TSESTree.PropertyDefinition) {
        const { value } = node;
        if (
          value?.type === AST_NODE_TYPES.ArrowFunctionExpression ||
          value?.type === AST_NODE_TYPES.FunctionExpression
        ) {
          check({ ...node, value });
        }
      },
    };
  },
});

export default eslintRule(rule);
