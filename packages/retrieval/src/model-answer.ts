import { modelCallError } from '@zukhruf/model-middleware/calls';

import { ModelUnavailableError } from './model-unavailable-error.ts';

/**
 * The answer of a call of `ai`. A call that failed rejects with a
 * ModelUnavailableError, and any other error passes as it is: a bug, an
 * abort, an answer that the AI SDK cannot use (ADR 0036). Every model call of
 * the package goes through it.
 */
export async function modelAnswer<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    const failed = modelCallError(error);
    throw failed === undefined ? error : new ModelUnavailableError(failed);
  }
}
