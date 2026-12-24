import { createHash } from 'node:crypto';

import type { BatchOptions, ModelRequest } from './batch.ts';

export type Format = Awaited<BatchOptions['output']['responseFormat']>;

// The SHA-256 that a saved attempt carries (ADR 0012): of the requests it
// sent, as its route filled them, and the output's response format. It is the
// digest of JSON.stringify({ requests, format }), hashed one request at a
// time, because a large send is longer than a JavaScript string can be.
export function requestsSha256(
  requests: readonly ModelRequest[],
  format: Format,
): string {
  const digest = createHash('sha256').update('{"requests":[');
  for (const [index, request] of requests.entries())
    digest.update(`${index === 0 ? '' : ','}${JSON.stringify(request)}`);
  digest.update(']');
  if (format !== undefined)
    digest.update(`,"format":${JSON.stringify(format)}`);
  return digest.update('}').digest('hex');
}
