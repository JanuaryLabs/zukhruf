import type { Rule } from 'eslint';

import {
  type AstNode,
  argumentsOf,
  identifierName,
  importOf,
  isAstNode,
  isType,
  parentOf,
  propertyName,
  resolvedVariable,
  unwrap,
} from '../authoring/ast.ts';
import { outsideDependencies, outsidePackages } from '../authoring/owner.ts';
import { scopedRule } from '../authoring/scoped-rule.ts';
import { entriesAt } from '../unknown-values.ts';

const ADDS_LISTENER = new Set([
  'on',
  'once',
  'addListener',
  'prependListener',
  'prependOnceListener',
]);
/** The signals that start a shutdown of @zukhruf/shutdown. */
const TERMINATION_SIGNALS = new Set<unknown>(['SIGINT', 'SIGTERM', 'SIGHUP']);
const PROCESS_MODULES = new Set(['process', 'node:process']);

/** The method that `node` calls, and the object it calls it on. */
function methodCall(
  node: unknown,
): { object: unknown; method: string | undefined } | undefined {
  if (!isType(node, 'CallExpression')) return undefined;
  const callee = unwrap(node['callee']);
  return isType(callee, 'MemberExpression')
    ? { object: unwrap(callee['object']), method: propertyName(callee) }
    : undefined;
}

/** `controller.abort(…)`, also behind `void` or `?.`. */
function isAbort(node: unknown): boolean {
  const value = unwrap(node);
  return isType(value, 'UnaryExpression') && value['operator'] === 'void'
    ? isAbort(value['argument'])
    : methodCall(value)?.method === 'abort';
}

/** Whether `node` is a function written in place that calls `abort` and does nothing else. */
function onlyAborts(node: unknown): boolean {
  if (
    !isType(node, 'ArrowFunctionExpression') &&
    !isType(node, 'FunctionExpression')
  ) {
    return false;
  }
  const body = node['body'];
  if (!isType(body, 'BlockStatement')) return isAbort(body);
  const statements = entriesAt(body, 'body');
  return (
    statements.length > 0 &&
    statements.every(
      (statement) =>
        (isType(statement, 'ExpressionStatement') &&
          isAbort(statement['expression'])) ||
        (isType(statement, 'ReturnStatement') &&
          isAbort(statement['argument'])),
    )
  );
}

/**
 * A program that listens for a termination signal and only aborts its work
 * ends with exit code 0, so its parent sees a process that completed its work.
 * Other listeners are correct programs: one that forwards the signal, ignores
 * it, resolves a promise, logs, sets an exit code or exits. A listener that is
 * a name can do any of these, so the rule does not report it.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a listener for a termination signal that only aborts; use Shutdown of @zukhruf/shutdown',
    },
    schema: [],
    messages: {
      onlyAborts:
        'This listener only aborts, so after Ctrl-C the process ends with exit code 0, as a process that completed its work does: `node app.js && next` runs `next`, and a container reports a success. Write `using shutdown = new Shutdown();` of @zukhruf/shutdown and give `shutdown.signal` to the work: the process then dies by the termination signal, and its parent sees an interrupted process. Write `const` in place of `using` when the work goes on after the end of the scope, as a server does, because `using` aborts the signal there.',
    },
  },
  create(context) {
    function isProcess(node: unknown): boolean {
      if (!isType(node, 'Identifier')) return false;
      const imported = importOf(context, node);
      if (imported !== undefined) {
        return (
          PROCESS_MODULES.has(imported.source) &&
          (imported.imported === 'default' || imported.imported === '*')
        );
      }
      return (
        identifierName(node) === 'process' &&
        (resolvedVariable(context, node)?.defs ?? []).length === 0
      );
    }

    /** The items of an array written in place, or in a `const` of this file. */
    function items(node: unknown): unknown[] {
      const list = unwrap(node);
      if (!isType(list, 'Identifier')) return arrayItems(list);
      const definition = resolvedVariable(context, list)?.defs[0];
      return definition?.type === 'Variable' &&
        definition.parent.kind === 'const' &&
        definition.node.id === definition.name
        ? arrayItems(unwrap(definition.node.init))
        : [];
    }

    /** The values that a loop gives `variable`: `for (const variable of […])` or `[…].forEach((variable) => …)`. */
    function loopItems(variable: AstNode): unknown[] {
      const definition = resolvedVariable(context, variable)?.defs[0];
      if (definition?.type === 'Variable') {
        const { node, name, parent: declaration } = definition;
        const loop = isAstNode(declaration) ? parentOf(declaration) : undefined;
        return isType(loop, 'ForOfStatement') &&
          loop['left'] === declaration &&
          node.id === name
          ? items(loop['right'])
          : [];
      }
      if (definition?.type !== 'Parameter' || !isAstNode(definition.node)) {
        return [];
      }
      const callback = definition.node;
      const call = parentOf(callback);
      if (call === undefined || argumentsOf(call)[0] !== callback) return [];
      const loop = methodCall(call);
      return loop?.method === 'forEach' &&
        entriesAt(callback, 'params')[0] === definition.name
        ? items(loop.object)
        : [];
    }

    function isTerminationSignal(node: unknown): boolean {
      const event = unwrap(node);
      return (isType(event, 'Identifier') ? loopItems(event) : [event]).some(
        (value) =>
          isType(value, 'Literal') && TERMINATION_SIGNALS.has(value['value']),
      );
    }

    return {
      CallExpression(node: Rule.Node) {
        if (!isAstNode(node)) return;
        const call = methodCall(node);
        if (call?.method === undefined || !ADDS_LISTENER.has(call.method)) {
          return;
        }
        const [event, listener] = argumentsOf(node);
        if (
          onlyAborts(unwrap(listener)) &&
          isProcess(call.object) &&
          isTerminationSignal(event)
        ) {
          context.report({ node, messageId: 'onlyAborts' });
        }
      },
    };
  },
};

function arrayItems(node: unknown): unknown[] {
  return isType(node, 'ArrayExpression') ? entriesAt(node, 'elements') : [];
}

// @zukhruf/shutdown is the one place that listens for a termination signal and
// then dies by it, and a package below it cannot import it.
const outsideShutdown = outsidePackages(['@zukhruf/shutdown']);
const outsideShutdownDependencies = outsideDependencies('@zukhruf/shutdown');

export default scopedRule(
  rule,
  (context) => outsideShutdown(context) && outsideShutdownDependencies(context),
);
