import { errors } from './errors.ts';
import { RetrieverUnavailableError } from './retriever-unavailable-error.ts';

/**
 * The retriever of a host could not answer. A host adapter throws it when its
 * source cannot answer: HTTP 503 or 429, a timeout of its own, a refusal
 * (ADR 0014).
 */
export class HostRetrieverUnavailableError extends RetrieverUnavailableError {
  override readonly name = 'HostRetrieverUnavailableError';
  static {
    errors.brand(this, 'HostRetrieverUnavailableError');
  }
  /** What the source answered, such as `HTTP 503`. */
  readonly reason: string;

  constructor(reason: string, options?: { readonly cause: unknown }) {
    super(`The retriever did not answer: ${reason}`, options);
    this.reason = reason;
  }
}
