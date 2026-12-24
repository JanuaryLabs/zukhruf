import type { Rule } from 'eslint';

/** Whether `value` is made with `prototype` as its prototype. Object.create gives `any`, and this gives it the type of the prototype. */
function inheritsFrom<T extends object>(
  value: unknown,
  prototype: T,
): value is T {
  return Object.getPrototypeOf(value) === prototype;
}

/**
 * `context` with other options, for a rule that runs another rule. ESLint
 * freezes the context of a rule, and its members are on its prototypes, so the
 * new context inherits from it.
 */
export function contextWithOptions(
  context: Rule.RuleContext,
  options: Rule.RuleContext['options'],
): Rule.RuleContext {
  const derived: unknown = Object.create(context, {
    options: { value: options },
  });
  // Always so: the check only tells the type to the compiler.
  if (!inheritsFrom(derived, context)) {
    throw new TypeError('The new rule context does not inherit from the old');
  }
  return derived;
}
