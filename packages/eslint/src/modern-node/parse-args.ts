import { ASTUtils, ESLintUtils, type TSESTree } from '@typescript-eslint/utils';

import { eslintRule } from '../authoring/rule-module.ts';

function isArgumentOf(
  call: TSESTree.Node | undefined,
  node: TSESTree.Node,
): boolean {
  return (
    call?.type === 'CallExpression' &&
    call.arguments.some((argument) => argument === node)
  );
}

/**
 * Whether `node` goes whole to a parser: an argument of a call, or the value
 * of `args` in an object that is an argument of a call, as in
 * `parseArgs({ args })`.
 */
function goesToCall(node: TSESTree.Node): boolean {
  const { parent } = node;
  if (isArgumentOf(parent, node)) return true;
  return (
    parent?.type === 'Property' &&
    parent.value === node &&
    !parent.computed &&
    ((parent.key.type === 'Identifier' && parent.key.name === 'args') ||
      (parent.key.type === 'Literal' && parent.key.value === 'args')) &&
    parent.parent.type === 'ObjectExpression' &&
    isArgumentOf(parent.parent.parent, parent.parent)
  );
}

/** `process.argv`, or `process.argv.slice(n)`, going whole to a call. */
function passedWhole(argv: TSESTree.MemberExpression): boolean {
  if (goesToCall(argv)) return true;
  const slice = argv.parent;
  return (
    slice.type === 'MemberExpression' &&
    slice.object === argv &&
    !slice.computed &&
    slice.property.type === 'Identifier' &&
    slice.property.name === 'slice' &&
    slice.parent.type === 'CallExpression' &&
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
    index.type === 'MemberExpression' &&
    index.object === argv &&
    index.computed &&
    index.property.type === 'Literal' &&
    index.property.value === 1 &&
    index.parent.type !== 'BinaryExpression'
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
          node.object.type !== 'Identifier' ||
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
