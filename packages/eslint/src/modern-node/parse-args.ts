import {
  ASTUtils,
  AST_NODE_TYPES,
  ESLintUtils,
  type TSESTree,
} from '@typescript-eslint/utils';

import {
  identifierName,
  isType,
  propertyName,
  unwrap,
} from '../authoring/ast.ts';
import { eslintRule } from '../authoring/rule-module.ts';

/**
 * The indexed and keyed collections of the language that can hold a word or its
 * number. One made from the words is a local copy, for the file to read by hand:
 * `new Set(process.argv).has('--dry')`.
 */
const collections = new Set([
  'Array',
  'BigInt64Array',
  'BigUint64Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'Int16Array',
  'Int32Array',
  'Int8Array',
  'Map',
  'Set',
  'Uint16Array',
  'Uint32Array',
  'Uint8Array',
  'Uint8ClampedArray',
]);

/** `Set`, `globalThis.Set` or `global.Set`. */
function isCollection(expression: unknown): boolean {
  const node = unwrap(expression);
  if (!isType(node, 'MemberExpression')) {
    return collections.has(identifierName(node) ?? '');
  }
  const object = identifierName(unwrap(node['object']));
  return (
    (object === 'globalThis' || object === 'global') &&
    collections.has(propertyName(node) ?? '')
  );
}

/** A call of a collection or of one of its static methods: `Array(…)`, `Array.of(…)`. */
function isCollectionCall(node: TSESTree.Node | undefined): boolean {
  if (node?.type !== AST_NODE_TYPES.CallExpression) return false;
  const callee = unwrap(node.callee);
  return (
    isCollection(callee) ||
    (isType(callee, 'MemberExpression') && isCollection(callee['object']))
  );
}

/**
 * Whether `node` goes whole to a parser or a program: an argument of a call or
 * of a constructor, or the value of `args` or `argv` in an object that is one,
 * as in `parseArgs({ args })`. On the way it may be spread, sit in an array
 * (`spawn(node, [cli, ...words])`) or have its type asserted.
 */
function goesToCall(node: TSESTree.Node): boolean {
  const { parent } = node;
  switch (parent?.type) {
    case AST_NODE_TYPES.CallExpression:
      return parent.arguments.some((argument) => argument === node);
    case AST_NODE_TYPES.NewExpression:
      return (
        parent.arguments.some((argument) => argument === node) &&
        !isCollection(parent.callee)
      );
    case AST_NODE_TYPES.ArrayExpression:
    case AST_NODE_TYPES.SpreadElement:
    case AST_NODE_TYPES.TSAsExpression:
    case AST_NODE_TYPES.TSNonNullExpression:
    case AST_NODE_TYPES.TSSatisfiesExpression:
    case AST_NODE_TYPES.TSTypeAssertion:
      // The bare words, `Array.from(process.argv)`, still pass as an argument (#10469).
      return !isCollectionCall(parent.parent) && goesToCall(parent);
    case AST_NODE_TYPES.Property: {
      const name = ASTUtils.getPropertyName(parent);
      return (
        parent.value === node &&
        (name === 'args' || name === 'argv') &&
        goesToCall(parent.parent)
      );
    }
    default:
      return false;
  }
}

/** `process.argv`, or `process.argv.slice(n)`, going whole to a call. */
function passedWhole(argv: TSESTree.MemberExpression): boolean {
  if (goesToCall(argv)) return true;
  const slice = argv.parent;
  return (
    slice.type === AST_NODE_TYPES.MemberExpression &&
    slice.object === argv &&
    !slice.computed &&
    slice.property.type === AST_NODE_TYPES.Identifier &&
    slice.property.name === 'slice' &&
    slice.parent.type === AST_NODE_TYPES.CallExpression &&
    slice.parent.callee === slice &&
    goesToCall(slice.parent)
  );
}

/**
 * `process.argv[1]` read as a value: the path of the entry script, which a CLI
 * needs to run itself again, as a helper command or a worker. Node gives that
 * path in ESM by no other API: `import.meta.main` says only whether this module
 * is the entry. In a comparison it is the main check, which stays reported.
 */
function isEntryScriptPath(argv: TSESTree.MemberExpression): boolean {
  const index = argv.parent;
  return (
    index.type === AST_NODE_TYPES.MemberExpression &&
    index.object === argv &&
    index.computed &&
    index.property.type === AST_NODE_TYPES.Literal &&
    index.property.value === 1 &&
    index.parent.type !== AST_NODE_TYPES.BinaryExpression
  );
}

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Parse the arguments with parseArgs of node:util, and check the entry point with import.meta.main',
    },
    schema: [],
    messages: {
      byHand:
        "Do not read process.argv by hand. Parse the arguments with parseArgs from node:util (or the app's CLI framework), and use import.meta.main to check whether this module is the entry point.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      MemberExpression(node) {
        if (
          node.object.type !== AST_NODE_TYPES.Identifier ||
          node.object.name !== 'process'
        ) {
          return;
        }
        const scope = sourceCode.getScope(node);
        if (ASTUtils.getPropertyName(node, scope) !== 'argv') return;
        // A `process` that the file declares is not Node's.
        const declared = ASTUtils.findVariable(scope, 'process')?.defs ?? [];
        if (declared.length > 0) return;
        if (passedWhole(node) || isEntryScriptPath(node)) return;
        context.report({ node, messageId: 'byHand' });
      },
    };
  },
});

export default eslintRule(rule);
