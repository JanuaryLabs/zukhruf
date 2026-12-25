import { modelCallError } from '@zukhruf/model-middleware/calls';

// Whether a model call failed for its key and not for its request: the host
// gave no key or no setting, or the provider answered 401. The `provider` of a
// LocalBatch is taken as one key, so the next request would fail in the same
// way; with a registry of several providers a refused key of one stops the
// requests of the others too (ADR 0003). A 402 and a 403 are no proof of a
// refused key: OpenRouter gives each of them for one request too.
export function keyRefused(error: unknown): boolean {
  const failure = modelCallError(error)?.failure;
  return (
    failure?.kind === 'not-configured' ||
    (failure?.kind === 'refused' && failure.statusCode === 401)
  );
}
