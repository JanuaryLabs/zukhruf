import { ErrorScope } from '@zukhruf/errors';
import type { ModelCallError } from '@zukhruf/model-middleware/calls';

import { RetrieverUnavailableError } from './retriever-unavailable-error.ts';

const errors = new ErrorScope('@zukhruf/retrieval');

/**
 * A model that a retriever calls did not give its answer: the provider refused
 * the call or did not answer, there is no key, or the provider has no such
 * model (ADR 0036). It is a RetrieverUnavailableError, so a fusion goes on
 * without the retriever and names it. The message says why, and the cause is
 * the ModelCallError, whose `failure` gives the kind.
 */
export class ModelUnavailableError extends RetrieverUnavailableError {
  override readonly name = 'ModelUnavailableError';

  static {
    errors.brandOperational(this, 'ModelUnavailableError');
  }

  declare readonly cause: ModelCallError;

  constructor(failed: ModelCallError) {
    super(failed.message, { cause: failed });
  }
}
