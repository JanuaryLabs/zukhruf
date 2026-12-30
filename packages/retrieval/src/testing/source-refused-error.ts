/**
 * The error of a host adapter whose source refused the call, such as with
 * HTTP 503. It is the host's own class: the adapter lists it in
 * `unavailable` (ADR 0037).
 */
export class SourceRefusedError extends Error {
  override readonly name = 'SourceRefusedError';
  readonly status: number;

  constructor(status: number, options?: { readonly cause: unknown }) {
    super(`The source answered HTTP ${status}`, options);
    this.status = status;
  }
}
