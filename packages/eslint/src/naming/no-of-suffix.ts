import { selectorRule } from '../authoring/selector-rule.ts';

/**
 * Before `Of`, a quantifier or a preposition is not a noun: `oneOf` repeats a
 * JSON Schema keyword, and `readAsOf` the SQL:2011 `AS OF` read.
 */
const ENDS_IN_OF =
  '[name=/[a-z0-9]Of$/]:not([name=/(^(all|any|one|as)|[a-z0-9](All|Any|One|As))Of$/])';
const FUNCTION_VALUE = '/^(ArrowFunctionExpression|FunctionExpression)$/';
/** A class gets these from `Object.prototype`, so their names are not chosen. */
const OBJECT_PROTOTYPE = ':not([name=/^(valueOf|isPrototypeOf)$/])';
const CHOSEN_MEMBER = '[computed=false]:not([override=true])';

/**
 * `signalOf(state)` names the data that the function reads, not what it does,
 * and it is usually behaviour kept outside the type that owns that data
 * (Feature Envy, Fowler's Refactoring). The rule reports the declaration that
 * chooses such a name: a function, a function-valued `const`, a class method
 * or function-valued field, and a method or function-typed property of an
 * interface. A name that a contract fixes passes: an `override`, a class's
 * `valueOf`, and an object-literal member, whose interface is reported where
 * it is declared. Overload and `declare` signatures pass; the implementation
 * is reported once. A name whose last word before `Of` is `all`, `any`, `one`
 * or `as` passes, such as `oneOf` and `readAsOf`.
 */
export default selectorRule({
  description: 'Disallow a function name that ends in Of',
  selectors: [
    `FunctionDeclaration > Identifier.id${ENDS_IN_OF}`,
    `VariableDeclarator[init.type=${FUNCTION_VALUE}] > Identifier.id${ENDS_IN_OF}`,
    `:matches(MethodDefinition, TSAbstractMethodDefinition)[kind="method"]${CHOSEN_MEMBER} > .key${ENDS_IN_OF}${OBJECT_PROTOTYPE}`,
    `PropertyDefinition${CHOSEN_MEMBER}[value.type=${FUNCTION_VALUE}] > .key${ENDS_IN_OF}`,
    `TSMethodSignature[computed=false] > .key${ENDS_IN_OF}`,
    `TSPropertySignature[computed=false][typeAnnotation.typeAnnotation.type="TSFunctionType"] > .key${ENDS_IN_OF}`,
  ],
  message:
    'A function name that ends in "Of" names the data that the function reads, not what it does. It usually marks behaviour that is outside the type that owns that data (Feature Envy). Do not only rename the function. Find all the functions that are related to it: the functions that take the same argument, read the same data or are called with it. Then use the refactor skill to redesign them as objects: move the behaviour into the class that owns the data (Move Function), and apply the design pattern that fits the problem correctly.',
});
