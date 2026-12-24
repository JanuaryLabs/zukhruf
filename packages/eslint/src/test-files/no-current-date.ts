import type { Rule, Scope } from 'eslint';

import {
  type AstNode,
  argumentsOf,
  globalReferences,
  isAssignedTo,
  isAstNode,
  isMemberOf,
  isType,
  parentOf,
  propertyName,
  resolvedVariable,
} from '../authoring/ast.ts';

const COMPARISONS = new Set<unknown>(['<', '>', '<=', '>=']);
const CASTS = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
]);
/** The parents that work with the date, so the test does not use it as it is. */
const WORKS_WITH = new Set([
  'MemberExpression',
  'TemplateLiteral',
  'UnaryExpression',
  'BinaryExpression',
]);

/** A number, or arithmetic on numbers, such as `60 * 1000`. */
function isNumber(node: unknown): boolean {
  if (isType(node, 'Literal')) return typeof node['value'] === 'number';
  return (
    isType(node, 'BinaryExpression') &&
    isNumber(node['left']) &&
    isNumber(node['right'])
  );
}

/** `node`, or the outermost cast around it: `node as T`, `node!`. */
function withCasts(node: AstNode): AstNode {
  const parent = parentOf(node);
  return parent && CASTS.has(parent.type) ? withCasts(parent) : node;
}

/** The call of `member`, or `member` itself when it is given as a value. */
function calledOrValue(member: AstNode): AstNode {
  const use = parentOf(member);
  return isType(use, 'CallExpression') && use['callee'] === member
    ? use
    : member;
}

/**
 * The read of the time that `date`, one of the global `dates` of the file,
 * starts: `new Date()`, `Date.now()`, `new Date(Date.now())`, or `Date.now` as
 * a value. A write such as `Date.now = …` reads no time.
 */
function dateRead(
  date: AstNode,
  dates: readonly unknown[],
): AstNode | undefined {
  const parent = parentOf(date);
  if (isType(parent, 'NewExpression') && parent['callee'] === date) {
    return argumentsOf(parent).length === 0 ? parent : undefined;
  }
  if (!isMemberOf(parent, date) || propertyName(parent) !== 'now') {
    return undefined;
  }
  if (isAssignedTo(parent)) return undefined;
  const read = calledOrValue(parent);
  const use = parentOf(read);
  return isType(use, 'NewExpression') && dates.includes(use['callee'])
    ? use
    : read;
}

/**
 * The call `Temporal.Now.<member>()` that the global `Temporal` starts. Each
 * member reads the clock except `timeZoneId`, which reads the zone of the
 * machine.
 */
function temporalRead(temporal: AstNode): AstNode | undefined {
  const now = parentOf(temporal);
  if (!isMemberOf(now, temporal) || propertyName(now) !== 'Now') {
    return undefined;
  }
  const member = parentOf(now);
  if (!isMemberOf(member, now) || propertyName(member) === 'timeZoneId') {
    return undefined;
  }
  const read = calledOrValue(member);
  return read === member ? undefined : read;
}

/** The variable that `value` is written to: `const x = value` or `x = value`. */
function variableSetTo(
  context: Rule.RuleContext,
  value: AstNode,
): Scope.Variable | undefined {
  const use = parentOf(value);
  if (isType(use, 'VariableDeclarator')) {
    return isType(use['id'], 'Identifier')
      ? context.sourceCode.getDeclaredVariables(use)[0]
      : undefined;
  }
  if (!isType(use, 'AssignmentExpression') || use['right'] !== value) {
    return undefined;
  }
  const target = use['left'];
  return isType(target, 'Identifier')
    ? resolvedVariable(context, target)
    : undefined;
}

/**
 * Whether `reference` compares its time with another, or takes one from the
 * other: `Date.now() - started`, `row.at >= before`, `started.getTime() - …`.
 */
function measures({ identifier }: Scope.Reference): boolean {
  if (!isAstNode(identifier)) return false;
  const held = withCasts(identifier);
  const member = parentOf(held);
  const time = isMemberOf(member, held) ? calledOrValue(member) : held;
  const use = parentOf(time);
  if (!isType(use, 'BinaryExpression')) return false;
  if (COMPARISONS.has(use['operator'])) return true;
  const other = use['left'] === time ? use['right'] : use['left'];
  return use['operator'] === '-' && !isNumber(other);
}

/** Whether the test uses the date `read` as it is. */
function isUsedAsItIs(context: Rule.RuleContext, read: AstNode): boolean {
  const value = withCasts(read);
  const use = parentOf(value);
  if (!use || WORKS_WITH.has(use.type)) return false;
  // `total += Date.now()` is arithmetic.
  if (isType(use, 'AssignmentExpression') && use['operator'] !== '=') {
    return false;
  }
  const variable = variableSetTo(context, value);
  if (!variable) return true;
  // `const realNow = Date.now` saves the function and reads no date.
  if (isType(read, 'MemberExpression')) return false;
  return !variable.references.some(measures);
}

/**
 * A test that takes its date from the real clock runs with another date each
 * time: it can fail on New Year's Eve or on a leap day, and nobody can run it
 * again as it was. The rule reports a read of the date that the test uses as it
 * is, such as `createdAt: new Date()` or `new TestClock(t, Date.now())`. A read
 * in arithmetic, in a comparison, in a template or under a method call passes,
 * and so does a variable that the test compares with another time or subtracts
 * from one: most of these compare with something outside the test that runs on
 * real time, such as a Docker engine (ADR 0027). A test that mocks the global
 * `Date` is reported too: the mock reaches the tests that run beside it, so the
 * code under test takes a clock instead (root ADR 0004). Names resolve through
 * scope, so a local binding named `Date` passes.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a test that takes its date from the real clock and uses it as it is',
    },
    schema: [],
    messages: {
      matched:
        "This test takes its date from the real clock ({{read}}), so each run uses another date: it can fail on New Year's Eve or on a leap day, and nobody can run it again as it was. Write the date as a constant, or give the code under test a clock that starts at a constant, such as new TestClock(t, Date.UTC(2026, 0, 1)). When a database or a file's time compares with the date, the constant must be on the right side of it.",
    },
  },
  create(context) {
    return {
      'Program:exit'(program) {
        const scope = context.sourceCode.getScope(program);
        const dates = globalReferences(scope, 'Date');
        const reads = [
          ...dates.map((date) => dateRead(date, dates)),
          ...globalReferences(scope, 'Temporal').map(temporalRead),
        ];
        for (const node of reads) {
          if (!node || !isUsedAsItIs(context, node)) continue;
          const read = context.sourceCode.getText(node);
          context.report({ node, messageId: 'matched', data: { read } });
        }
      },
    };
  },
};

export default rule;
