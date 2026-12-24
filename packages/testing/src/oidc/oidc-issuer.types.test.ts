// A claim that only the type checker sees: it holds when typecheck passes.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { OidcIssuerService } from './oidc-issuer.ts';

/** What a service type of the Compose Specification asks for: any string key. */
type ComposeService = { [name: string]: unknown };

void test('the service of an issuer is a compose service as it is', () => {
  const issuer: OidcIssuerService = {
    image: 'oidc-issuer:test',
    environment: { OIDC_ISSUER_CONFIG: '{}' },
  };

  const service: ComposeService = issuer;

  assert.equal(service['image'], 'oidc-issuer:test');
});
