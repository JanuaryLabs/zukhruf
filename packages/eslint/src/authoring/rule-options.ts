import type { Rule } from 'eslint';

/** Whether `value` is made with `prototype` as its prototype. Object.create gives `any`, and this gives it the type of the prototype. */
function inheritsFrom<T extends object>(
  value: unknown,
  prototype: T,
): value is T {
  return Object.getPrototypeOf(value) === prototype;
}

/**
 * `context` with another `member`, for a rule that runs another rule. ESLint
 * freezes the context of a rule, and its members are on its prototypes, so the
 * new context inherits from it.
 */
function contextWith<Member extends 'options' | 'report'>(
  context: Rule.RuleContext,
  member: Member,
  value: Rule.RuleContext[Member],
): Rule.RuleContext {
  const derived: unknown = Object.create(context, { [member]: { value } });
  // Always so: the check only tells the type to the compiler.
  if (!inheritsFrom(derived, context)) {
    throw new TypeError('The new rule context does not inherit from the old');
  }
  return derived;
}

/** `context` with other options. */
export function contextWithOptions(
  context: Rule.RuleContext,
  options: Rule.RuleContext['options'],
): Rule.RuleContext {
  return contextWith(context, 'options', options);
}

/** `context` that gives each finding of the rule to `report`. */
export function contextWithReport(
  context: Rule.RuleContext,
  report: Rule.RuleContext['report'],
): Rule.RuleContext {
  return contextWith(context, 'report', report);
}
