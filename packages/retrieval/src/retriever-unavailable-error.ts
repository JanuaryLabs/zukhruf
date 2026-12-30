import { errors } from './errors.ts';

/**
 * A retriever could not answer, and a search can go on without it, as
 * Elasticsearch's `skip_unavailable` skips a cluster (ADR 0014). A family: only
 * a leaf is thrown. It is closed: a host throws an error of its own, whose
 * class its retriever lists in `unavailable` (ADR 0037).
 */
export abstract class RetrieverUnavailableError extends Error {
  abstract override readonly name:
    'ModelUnavailableError' | 'NoRetrieverAnsweredError';
  static {
    errors.brandFamily(this, 'RetrieverUnavailableError');
  }
}
