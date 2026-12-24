import type { Rule } from 'eslint';
import tseslint from 'typescript-eslint';

import { ruleOf } from '../authoring/rule-module.ts';

const community = ruleOf(tseslint.plugin, 'no-unnecessary-type-parameters');

/** A selector of the community rule that visits a class. */
const CLASS_SELECTOR = /\bClass(?:Declaration|Expression)\b/;

/**
 * typescript-eslint's `no-unnecessary-type-parameters` without its check of
 * classes, for which it has no option. A type parameter that an abstract class
 * uses once is the contract that each subclass fills, and one that a function
 * uses once is a cast in disguise (docs/adr/0034).
 */
const rule: Rule.RuleModule = {
  ...community,
  meta: {
    ...community.meta,
    docs: {
      description:
        'Disallow a type parameter that a function signature uses only once',
    },
  },
  create(context) {
    return Object.fromEntries(
      Object.entries(community.create(context)).filter(
        ([selector]) => !CLASS_SELECTOR.test(selector),
      ),
    );
  },
};

export default rule;
