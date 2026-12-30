import { errors } from './errors.ts';

/**
 * A retriever could not answer, and a search can go on without it, as
 * Elasticsearch's `skip_unavailable` skips a cluster (ADR 0014). A family: only
 * a leaf is thrown, and a host adapter throws `HostRetrieverUnavailableError`.
 */
export abstract class RetrieverUnavailableError extends Error {
  abstract override readonly name:
    | 'HostRetrieverUnavailableError'
    | 'ModelUnavailableError'
    | 'NoRetrieverAnsweredError';
  static {
    errors.brandFamily(this, 'RetrieverUnavailableError');
  }
}
