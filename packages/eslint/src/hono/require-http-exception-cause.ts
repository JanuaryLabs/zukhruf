import { selectorRule } from '../authoring/selector-rule.ts';

const NEW_HTTP_EXCEPTION = "NewExpression[callee.name='HTTPException']";
const CAUSE_OR_RES =
  ':matches(Property[key.name=/^(cause|res)$/][computed=false], Property[key.value=/^(cause|res)$/], SpreadElement)';

/**
 * A client tells one failure from another by the code in the cause. An
 * exception with only a status, or a status and a message, gives it nothing to
 * branch on. With `res` the client gets that response, so there is no JSON body
 * to carry a code. Options that the literal does not show, a variable, a call
 * or a spread, are not reported. No fix: the code is part of the API, and a
 * person names it.
 */
export default selectorRule({
  description: 'Require a cause in the options of a new HTTPException',
  selectors: [
    `${NEW_HTTP_EXCEPTION}[arguments.length=1]:not([arguments.0.type='SpreadElement'])`,
    `${NEW_HTTP_EXCEPTION}[arguments.1.type='ObjectExpression']:not(:has(> ObjectExpression.arguments:has(> ${CAUSE_OR_RES})))`,
  ],
  message:
    "This HTTPException has no cause, so the client cannot tell this failure from another one with the same status. Write the full form: new HTTPException(404, { message, cause: { code: 'orders/not-found', detail } }).",
});
