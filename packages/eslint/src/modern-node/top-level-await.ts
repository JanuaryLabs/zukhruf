import {
  ASTUtils,
  AST_NODE_TYPES,
  ESLintUtils,
  type TSESLint,
  type TSESTree,
} from '@typescript-eslint/utils';

import { eslintRule } from '../authoring/rule-module.ts';
import { isEsModule } from '../workspace/module-format.ts';

type Handler = TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression;

/** One `.then(…)`, `.catch(…)` or `.finally(…)` on the promise of main(). */
interface Reaction {
  readonly method: string;
  readonly arguments: TSESTree.CallExpressionArgument[];
}

/** A `catch …` clause, and the nodes of the statement that it keeps. */
interface CatchClause {
  readonly text: string;
  readonly kept: readonly TSESTree.Node[];
}

/** A statement that starts main() and does not await it. */
interface Start {
  readonly statement: TSESTree.ExpressionStatement;
  readonly call: TSESTree.CallExpression;
  readonly reactions: readonly Reaction[];
}

const REACTIONS = new Set(['then', 'catch', 'finally']);

function isAsyncFunction(node: TSESTree.Node | null | undefined): boolean {
  return ASTUtils.isFunction(node) && node.async && !node.generator;
}

/** Whether `callee` is `main`, an async function that this file declares once. */
function isAsyncMain(
  sourceCode: Readonly<TSESLint.SourceCode>,
  callee: TSESTree.Node,
): boolean {
  if (callee.type !== AST_NODE_TYPES.Identifier || callee.name !== 'main') {
    return false;
  }
  const [definition, ...others] =
    ASTUtils.findVariable(sourceCode.getScope(callee), callee)?.defs ?? [];
  if (!definition || others.length > 0) return false;
  const { node, parent } = definition;
  return node.type === AST_NODE_TYPES.VariableDeclarator
    ? parent?.type === AST_NODE_TYPES.VariableDeclaration &&
        parent.kind === 'const' &&
        isAsyncFunction(node.init)
    : isAsyncFunction(node);
}

/** The start of main() that `statement` is: with or without `void` and reactions. */
function readStart(
  sourceCode: Readonly<TSESLint.SourceCode>,
  statement: TSESTree.ExpressionStatement,
): Start | undefined {
  const { expression } = statement;
  let node: TSESTree.Node =
    expression.type === AST_NODE_TYPES.UnaryExpression &&
    expression.operator === 'void'
      ? expression.argument
      : expression;
  const reactions: Reaction[] = [];
  while (node.type === AST_NODE_TYPES.CallExpression) {
    const callee: TSESTree.Node = node.callee;
    if (isAsyncMain(sourceCode, callee)) {
      return { statement, call: node, reactions };
    }
    if (callee.type !== AST_NODE_TYPES.MemberExpression) return undefined;
    const method = ASTUtils.getPropertyName(callee);
    if (method === null || !REACTIONS.has(method)) return undefined;
    reactions.unshift({ method, arguments: node.arguments });
    node = callee.object;
  }
  return undefined;
}

/** The functions, and the class bodies, that `node` is in. */
function enclosingOwners(node: TSESTree.Node): TSESTree.Node[] {
  const owners: TSESTree.Node[] = [];
  for (let at = node.parent; at; at = at.parent) {
    if (ASTUtils.isFunction(at) || at.type === AST_NODE_TYPES.ClassBody) {
      owners.push(at);
    }
  }
  return owners;
}

/** `console.error` or `report`: reading it runs no code of the file. */
function isPlainName(node: TSESTree.Node): boolean {
  return (
    (node.type === AST_NODE_TYPES.Identifier && node.name !== 'undefined') ||
    (node.type === AST_NODE_TYPES.MemberExpression &&
      !node.computed &&
      isPlainName(node.object))
  );
}

function rootName(node: TSESTree.Node): string | undefined {
  if (node.type === AST_NODE_TYPES.MemberExpression) {
    return rootName(node.object);
  }
  return node.type === AST_NODE_TYPES.Identifier ? node.name : undefined;
}

/** A module that exports a value has importers, and an await makes them wait. */
function exportsValue({ body }: TSESTree.Program): boolean {
  return body.some((statement) => {
    switch (statement.type) {
      case AST_NODE_TYPES.ExportNamedDeclaration:
        return (
          statement.exportKind === 'value' &&
          (statement.declaration !== null || statement.specifiers.length > 0)
        );
      case AST_NODE_TYPES.ExportAllDeclaration:
        return statement.exportKind === 'value';
      case AST_NODE_TYPES.ExportDefaultDeclaration:
        return true;
      default:
        return false;
    }
  });
}

/**
 * A module can await the main function that it declares. Without the await, the
 * module ends while main still runs, and each file writes its own way to report
 * the failure. `unicorn/prefer-top-level-await` reports each promise that a
 * module starts, also one that the program starts on purpose and does not wait
 * for, such as the connection of a server to a chat service. So this rule reads
 * only `main`, an async function that the same file declares.
 */
const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'suggestion',
    docs: { description: 'Await main() at the top level of a module' },
    fixable: 'code',
    schema: [],
    messages: {
      awaitMain:
        'A module can await its own main function. Write await main(); at the top level. When the file handles the failure itself, write try { await main(); } catch (error) { … }.',
    },
  },
  create(context) {
    const { sourceCode } = context;
    const starts: Start[] = [];
    // Functions whose body means something else, or does not parse, in a
    // catch block: it returns, declares a var, or reads arguments or
    // new.target.
    const bound = new Set<TSESTree.Node>();

    function bindToFunction(node: TSESTree.Node): void {
      const owner = enclosingOwners(node)[0];
      if (owner) bound.add(owner);
    }

    /** Whether each comment of `statement` is inside a node that the fix keeps. */
    function keepsComments(
      statement: TSESTree.Node,
      kept: readonly TSESTree.Node[],
    ): boolean {
      return sourceCode
        .getCommentsInside(statement)
        .every(({ range: [start, end] }) =>
          kept.some(({ range }) => range[0] <= start && end <= range[1]),
        );
    }

    /** The clause with the body of `handler`, when a catch can hold it. */
    function inlineClause(handler: Handler): CatchClause | undefined {
      const { body, params } = handler;
      const [param, ...others] = params;
      if (bound.has(handler) || handler.generator || handler.id) {
        return undefined;
      }
      if (others.length > 0) return undefined;
      let binding = '';
      if (param) {
        // A catch clause takes a name with no type, or with any or unknown.
        const type =
          param.type === AST_NODE_TYPES.Identifier
            ? (param.typeAnnotation?.typeAnnotation.type ??
              AST_NODE_TYPES.TSUnknownKeyword)
            : undefined;
        if (
          type !== AST_NODE_TYPES.TSUnknownKeyword &&
          type !== AST_NODE_TYPES.TSAnyKeyword
        ) {
          return undefined;
        }
        // `(error) => { function error() {} }` declares the name twice.
        const declaredTwice = sourceCode
          .getDeclaredVariables(handler)
          .some(({ defs }) => defs.length > 1);
        if (declaredTwice) return undefined;
        binding = `(${sourceCode.getText(param)}) `;
      }
      if (body.type === AST_NODE_TYPES.BlockStatement) {
        return {
          text: `catch ${binding}${sourceCode.getText(body)}`,
          kept: [body],
        };
      }
      // An expression that starts with one of these is no statement.
      const text = sourceCode.getText(body);
      if (/^(?:\{|(?:async|class|function|let)\b)/u.test(text)) {
        return undefined;
      }
      return { text: `catch ${binding}{\n  ${text};\n}`, kept: [body] };
    }

    /** The `catch …` clause that does what `handler` does, when there is one. */
    function catchClause(
      handler: TSESTree.CallExpressionArgument,
    ): CatchClause | undefined {
      if (
        handler.type === AST_NODE_TYPES.ArrowFunctionExpression ||
        handler.type === AST_NODE_TYPES.FunctionExpression
      ) {
        return inlineClause(handler);
      }
      // A handler named `error` would be hidden by the binding of the clause.
      if (!isPlainName(handler) || rootName(handler) === 'error') {
        return undefined;
      }
      return {
        text: `catch (error) {\n  ${sourceCode.getText(handler)}(error);\n}`,
        kept: [handler],
      };
    }

    function awaitFix({
      statement,
      call,
      reactions,
    }: Start): TSESLint.ReportFixFunction | null {
      const { ast } = sourceCode;
      if (ast.body.at(-1) !== statement || exportsValue(ast)) return null;
      const main = sourceCode.getText(call);
      const [reaction, ...others] = reactions;
      if (!reaction) {
        return keepsComments(statement, [call])
          ? (fixer) => fixer.replaceText(statement, `await ${main};`)
          : null;
      }
      const [handler, ...rest] = reaction.arguments;
      if (
        others.length > 0 ||
        reaction.method !== 'catch' ||
        !handler ||
        rest.length > 0 ||
        // The handler does not see an argument that throws; a try would.
        !call.arguments.every(
          (argument) =>
            argument.type === AST_NODE_TYPES.Literal || isPlainName(argument),
        )
      ) {
        return null;
      }
      const clause = catchClause(handler);
      if (!clause || !keepsComments(statement, [call, ...clause.kept])) {
        return null;
      }
      return (fixer) =>
        fixer.replaceText(
          statement,
          `try {\n  await ${main};\n} ${clause.text}`,
        );
    }

    return {
      ReturnStatement: bindToFunction,
      'VariableDeclaration[kind="var"]': bindToFunction,
      ':matches(Identifier[name="arguments"], MetaProperty[meta.name="new"])'(
        node: TSESTree.Node,
      ) {
        for (const owner of enclosingOwners(node)) bound.add(owner);
      },
      ExpressionStatement(node) {
        if (enclosingOwners(node).length > 0) return;
        const start = readStart(sourceCode, node);
        if (start && isEsModule(context.filename)) starts.push(start);
      },
      'Program:exit'() {
        for (const start of starts) {
          context.report({
            node: start.statement,
            messageId: 'awaitMain',
            fix: awaitFix(start),
          });
        }
      },
    };
  },
});

export default eslintRule(rule);
