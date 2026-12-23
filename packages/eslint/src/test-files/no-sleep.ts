import type { Rule, Scope } from 'eslint';

import {
  type AstNode,
  argumentsOf,
  identifierName,
  importOf,
  isAstNode,
  isMemberOf,
  isType,
  parentOf,
  propertyName,
  resolvedVariable,
} from '../authoring/ast.ts';
import { reportedLoop } from './no-sleep-poll-loop.ts';

const PROMISE_TIMERS = new Set(['node:timers/promises', 'timers/promises']);
const CALLBACK_TIMERS = new Set(['node:timers', 'timers']);
const WHOLE_MODULE = new Set(['*', 'default']);

/** Whether `node` reads the global `name`, which no local binding shadows. */
function isGlobal(
  context: Rule.RuleContext,
  node: unknown,
  name: string,
): boolean {
  if (!isType(node, 'Identifier') || identifierName(node) !== name) {
    return false;
  }
  const variable = resolvedVariable(context, node);
  return variable === undefined || variable.defs.length === 0;
}

/**
 * The export of one of `modules` that `node` reads, as a path: `setTimeout`,
 * `scheduler.wait`. An alias, a namespace and a default import give the same path.
 */
function exportRead(
  context: Rule.RuleContext,
  node: unknown,
  modules: ReadonlySet<string>,
): string | undefined {
  if (isType(node, 'Identifier')) {
    const binding = importOf(context, node);
    if (!binding || !modules.has(binding.source)) return undefined;
    return WHOLE_MODULE.has(binding.imported) ? '' : binding.imported;
  }
  if (!isType(node, 'MemberExpression')) return undefined;
  const object = exportRead(context, node['object'], modules);
  const property = propertyName(node);
  if (object === undefined || property === undefined) return undefined;
  return object === '' ? property : `${object}.${property}`;
}

/** `delay(ms, { clock: globalThis })` of `@zukhruf/async`, whose own tests import it by a relative path. */
function isRealDelay(context: Rule.RuleContext, call: AstNode): boolean {
  const callee = call['callee'];
  const binding = isType(callee, 'Identifier')
    ? importOf(context, callee)
    : undefined;
  if (
    binding?.imported !== 'delay' ||
    !(binding.source === '@zukhruf/async' || binding.source.startsWith('.'))
  ) {
    return false;
  }
  const options = argumentsOf(call)[1];
  const properties: unknown = isAstNode(options)
    ? options['properties']
    : undefined;
  return (
    Array.isArray(properties) &&
    properties.some(
      (property: unknown) =>
        isType(property, 'Property') &&
        identifierName(property['key']) === 'clock' &&
        isGlobal(context, property['value'], 'globalThis'),
    )
  );
}

/** A call that gives a promise of a timer on the real clock. */
function isSleepCall(context: Rule.RuleContext, call: AstNode): boolean {
  const timer = exportRead(context, call['callee'], PROMISE_TIMERS);
  return (
    timer === 'setTimeout' ||
    timer === 'scheduler.wait' ||
    isRealDelay(context, call)
  );
}

/** `setTimeout(callback, ms)` on the real clock; `clock.setTimeout(…)` is on a clock that the test gives. */
function isRealTimer(context: Rule.RuleContext, node: AstNode): boolean {
  if (!isType(node, 'CallExpression')) return false;
  const callee = node['callee'];
  return (
    isGlobal(context, callee, 'setTimeout') ||
    exportRead(context, callee, CALLBACK_TIMERS) === 'setTimeout' ||
    (isType(callee, 'MemberExpression') &&
      propertyName(callee) === 'setTimeout' &&
      isGlobal(context, callee['object'], 'globalThis'))
  );
}

/** Whether `reference` is the callback of a timer on the real clock, or is in it. */
function isInTimerCallback(
  context: Rule.RuleContext,
  { identifier }: Scope.Reference,
): boolean {
  let child: AstNode | undefined = isAstNode(identifier)
    ? identifier
    : undefined;
  while (child) {
    const parent = parentOf(child);
    if (
      parent &&
      argumentsOf(parent)[0] === child &&
      isRealTimer(context, parent)
    ) {
      return true;
    }
    child = parent;
  }
  return false;
}

/**
 * `new Promise((resolve) => setTimeout(resolve, ms))` in any spelling: a
 * promise that only a timer settles. When something else can settle it too,
 * such as an abort or the exit of a child, the timer is a limit and no wait.
 */
function isSleepPromise(context: Rule.RuleContext, node: AstNode): boolean {
  const executor = argumentsOf(node)[0];
  if (
    !isGlobal(context, node['callee'], 'Promise') ||
    !(
      isType(executor, 'ArrowFunctionExpression') ||
      isType(executor, 'FunctionExpression')
    )
  ) {
    return false;
  }
  const settles = context.sourceCode
    .getDeclaredVariables(executor)
    .filter(({ defs }) => defs[0]?.type === 'Parameter')
    .flatMap(({ references }) => references);
  return (
    settles.length > 0 &&
    settles.every((reference) => isInTimerCallback(context, reference))
  );
}

/** Whether `promise` is an element of the array of `Promise.race([…])`. */
function isRaced(context: Rule.RuleContext, promise: AstNode): boolean {
  const array = parentOf(promise);
  const race = array && parentOf(array);
  if (
    !isType(array, 'ArrayExpression') ||
    !isType(race, 'CallExpression') ||
    argumentsOf(race)[0] !== array
  ) {
    return false;
  }
  const callee = race['callee'];
  return (
    isType(callee, 'MemberExpression') &&
    propertyName(callee) === 'race' &&
    isGlobal(context, callee['object'], 'Promise')
  );
}

/** `promise`, or the last call of the chain on it: `sleep(ms).then(…).catch(…)`. */
function wholeChain(promise: AstNode): AstNode {
  const member = parentOf(promise);
  if (!isMemberOf(member, promise)) return promise;
  const call = parentOf(member);
  return isType(call, 'CallExpression') && call['callee'] === member
    ? wholeChain(call)
    : promise;
}

/** Whether `tests/no-timer-race` checks this sleep: a race takes it, in place or from a variable. */
function isTimerOfRace(context: Rule.RuleContext, sleep: AstNode): boolean {
  const promise = wholeChain(sleep);
  if (isRaced(context, promise)) return true;
  const declarator = parentOf(promise);
  return (
    isType(declarator, 'VariableDeclarator') &&
    context.sourceCode
      .getDeclaredVariables(declarator)
      .some(({ references }) =>
        references.some(
          ({ identifier }) =>
            isAstNode(identifier) && isRaced(context, identifier),
        ),
      )
  );
}

/**
 * A test that waits a fixed time on the real clock is slow when the time is
 * long and fails under load when it is short, and it never proves what it waits
 * for. The rule answers only "does this test wait a fixed time on the real
 * clock?", not whether the wait is justified (ADR 0030). It follows names
 * through scope, so a `sleep` that is no timer passes, and so does a timer of a
 * clock that the test gives. Each place has one finding: a sleep in a poll loop
 * belongs to `tests/no-sleep-poll-loop`, and a timer in a race belongs to
 * `tests/no-timer-race`.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow a test that waits a fixed time on the real clock',
    },
    schema: [],
    messages: {
      matched:
        'This test waits a fixed time on the real clock: it is slow when the time is long, and it fails under load when the time is short. Take the first of these that fits. 1. Await an event that the code under test publishes, or a promise that the fake opens. 2. To see that nothing more happens, `await clock.tick(0)` of a TestClock (@zukhruf/testing/clock): it returns when the promise work of this process and the targets attached to the clock have run, and it does not know of an open file, socket or child process. 3. When the code waits on time, give it a TestClock as an input and step it. 4. For a fact that nothing pushes, `waitFor(check, { signal: t.signal })` of @zukhruf/testing/async. A fake that must be slow waits on a promise that the test opens. Do not move the sleep into a helper. This rule is a warning now, and it becomes an error soon.',
    },
  },
  create(context) {
    const check = (
      node: Rule.Node,
      isSleep: (context: Rule.RuleContext, node: AstNode) => boolean,
    ) => {
      if (!isAstNode(node) || !isSleep(context, node)) return;
      const parent = parentOf(node);
      if (parent && reportedLoop(parent)) return;
      if (isTimerOfRace(context, node)) return;
      context.report({ node, messageId: 'matched' });
    };
    return {
      CallExpression: (node) => check(node, isSleepCall),
      NewExpression: (node) => check(node, isSleepPromise),
    };
  },
};

export default rule;
