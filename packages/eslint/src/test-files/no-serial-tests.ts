import {
  ASTUtils,
  AST_NODE_TYPES,
  ESLintUtils,
  TSESLint,
  type TSESTree,
} from '@typescript-eslint/utils';

import { eslintRule } from '../authoring/rule-module.ts';
import { DECLARATIONS } from './declarations.ts';

// @zukhruf/parameterized-test exports node:test's declarations with `each`.
const SOURCES = /^(?:(?:node:)?test|@zukhruf\/parameterized-test)$/;
const MODIFIERS = new Set(['only', 'skip', 'todo']);

type Resolve = (
  identifier: TSESTree.Identifier,
) => TSESLint.Scope.Variable | null;

function importedName(specifier: TSESTree.ImportSpecifier): string {
  return specifier.imported.type === AST_NODE_TYPES.Identifier
    ? specifier.imported.name
    : specifier.imported.value;
}

/** The import clause of a node:test or @zukhruf/parameterized-test binding. */
function testImport(
  resolve: Resolve,
  node: TSESTree.Node,
): TSESTree.ImportClause | undefined {
  if (node.type !== AST_NODE_TYPES.Identifier) return undefined;
  const definition = resolve(node)?.defs[0];
  if (
    definition?.type !== TSESLint.Scope.DefinitionType.ImportBinding ||
    definition.node.type === AST_NODE_TYPES.TSImportEqualsDeclaration
  ) {
    return undefined;
  }
  const clause = definition.node;
  return clause.parent.type === AST_NODE_TYPES.ImportDeclaration &&
    SOURCES.test(clause.parent.source.value)
    ? clause
    : undefined;
}

/**
 * `test`, `it`, `describe` or `suite`, also under another name, as a default
 * import, as `ns.test`, with `.only`, `.skip` or `.todo`, and the subtest
 * `t.test`.
 */
function declares(resolve: Resolve, callee: TSESTree.Node): boolean {
  if (callee.type === AST_NODE_TYPES.Identifier) {
    const clause = testImport(resolve, callee);
    return (
      clause?.type === AST_NODE_TYPES.ImportDefaultSpecifier ||
      (clause?.type === AST_NODE_TYPES.ImportSpecifier &&
        DECLARATIONS.has(importedName(clause)))
    );
  }
  if (
    callee.type !== AST_NODE_TYPES.MemberExpression ||
    callee.property.type !== AST_NODE_TYPES.Identifier
  ) {
    return false;
  }
  const property = callee.property.name;
  return (
    (MODIFIERS.has(property) && declares(resolve, callee.object)) ||
    (DECLARATIONS.has(property) &&
      testImport(resolve, callee.object)?.type ===
        AST_NODE_TYPES.ImportNamespaceSpecifier) ||
    (property === 'test' && isTestContext(resolve, callee.object))
  );
}

/** A parameter typed `TestContext`, or the first parameter of a declaration's callback. */
function isTestContext(resolve: Resolve, node: TSESTree.Node): boolean {
  if (node.type !== AST_NODE_TYPES.Identifier) return false;
  const definition = resolve(node)?.defs[0];
  if (definition?.type !== TSESLint.Scope.DefinitionType.Parameter)
    return false;
  const parameter = definition.name;
  const annotation = parameter.typeAnnotation?.typeAnnotation;
  if (annotation?.type === AST_NODE_TYPES.TSTypeReference) {
    const clause = testImport(resolve, annotation.typeName);
    if (
      clause?.type === AST_NODE_TYPES.ImportSpecifier &&
      importedName(clause) === 'TestContext'
    ) {
      return true;
    }
  }
  const callback = definition.node;
  const call = callback.parent;
  return (
    callback.params[0] === parameter &&
    call.type === AST_NODE_TYPES.CallExpression &&
    call.arguments.some((argument) => argument === callback) &&
    declares(resolve, call.callee)
  );
}

/** The options object of an argument: written inline, or a `const` that holds one. */
function optionsObject(
  resolve: Resolve,
  argument: TSESTree.Node,
): TSESTree.ObjectExpression | undefined {
  if (argument.type === AST_NODE_TYPES.ObjectExpression) return argument;
  if (argument.type !== AST_NODE_TYPES.Identifier) return undefined;
  const definition = resolve(argument)?.defs[0];
  return definition?.type === TSESLint.Scope.DefinitionType.Variable &&
    definition.parent.kind === 'const' &&
    definition.node.init?.type === AST_NODE_TYPES.ObjectExpression
    ? definition.node.init
    : undefined;
}

function isConcurrencyKey(property: TSESTree.Property): boolean {
  const { key } = property;
  if (key.type === AST_NODE_TYPES.Literal) return key.value === 'concurrency';
  return (
    !property.computed &&
    key.type === AST_NODE_TYPES.Identifier &&
    key.name === 'concurrency'
  );
}

/**
 * The test runner of `@zukhruf/nx` runs the tests of a file at the same time,
 * at most `os.availableParallelism()` of a suite at once (#6729, ADR 0026), so
 * a `concurrency` option on a test, a suite or a subtest can only make its
 * tests wait for each other: `false`, `1` or any number caps them, and an
 * expression is one of those at run time. `concurrency: true` asks for what
 * the runner already does, and the runner bounds it, so it passes. A test that needs an order shares state
 * with the test before it; the fix removes that state (#6308).
 */
const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a concurrency option other than true on a test, suite or subtest: tests run at once by default',
    },
    schema: [],
    messages: {
      serial:
        'Tests run at once by default, so this concurrency option can only make them wait for each other. A test that needs an order shares state with another test: remove that state instead (#6308), and remove the option.',
    },
  },
  create(context) {
    const resolve: Resolve = (identifier) =>
      ASTUtils.findVariable(
        context.sourceCode.getScope(identifier),
        identifier,
      );
    return {
      CallExpression(node) {
        if (!declares(resolve, node.callee)) return;
        for (const argument of node.arguments) {
          const options = optionsObject(resolve, argument);
          for (const property of options?.properties ?? []) {
            if (
              property.type !== AST_NODE_TYPES.Property ||
              !isConcurrencyKey(property)
            ) {
              continue;
            }
            const { value } = property;
            if (value.type === AST_NODE_TYPES.Literal && value.value === true)
              continue;
            context.report({ node: property, messageId: 'serial' });
          }
        }
      },
    };
  },
});

export default eslintRule(rule);
