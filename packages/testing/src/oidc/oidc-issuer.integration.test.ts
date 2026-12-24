import assert from 'node:assert/strict';
import { hash, randomBytes } from 'node:crypto';
import { type IncomingMessage, request } from 'node:http';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';

import fetchCookie from 'fetch-cookie';
import {
  createRemoteJWKSet,
  decodeProtectedHeader,
  errors,
  jwtVerify,
} from 'jose';

import type { Container } from '@zukhruf/docker';

import { waitFor } from '../async/index.ts';
import { DockerTestbed } from '../docker/index.ts';
import { type WaitStrategy, forLogMessage } from '../docker/wait-strategy.ts';
import {
  OidcIssuer,
  type StartedOidcIssuer,
  authorize,
} from './oidc-issuer.ts';

const RESOURCE = 'https://api.test/mcp';

const SETTINGS = {
  resources: [
    {
      resource: RESOURCE,
      scopes: ['openid', 'email'],
      identityClaims: ['email'],
    },
  ],
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The JSON object of a body. */
async function jsonObject(
  body: Promise<unknown>,
): Promise<Record<string, unknown>> {
  const value = await body;
  assert.ok(isRecord(value), `${JSON.stringify(value)} is not a JSON object`);
  return value;
}

/** The discovery document of the origin `host`, reached through the published port of `issuer` with that Host, as a compose alias reaches it. */
async function discoveryAt(
  issuer: StartedOidcIssuer,
  host: string,
  signal: AbortSignal,
): Promise<{ status: number | undefined; body: Record<string, unknown> }> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(
      {
        host: issuer.server.host,
        port: issuer.server.port,
        path: '/.well-known/openid-configuration',
        headers: { host },
        signal,
      },
      resolve,
    )
      .on('error', reject)
      .end();
  });
  return {
    status: response.statusCode,
    body: await jsonObject(json(response)),
  };
}

async function keySet(issuer: StartedOidcIssuer, signal: AbortSignal) {
  const response = await fetch(
    new URL('.well-known/openid-configuration', issuer.url),
    { signal },
  );
  const discovery = await jsonObject(response.json());
  return {
    discovery,
    jwks: createRemoteJWKSet(new URL(String(discovery['jwks_uri']))),
  };
}

test('signIn signs an email in through the test client document with no page, and its access token is an RFC 9068 JWT for the resource that verifies against the key set of discovery', async (t) => {
  // Arrange
  await using issuer = await new OidcIssuer({
    environment: process.env,
  }).start(SETTINGS, { signal: t.signal });
  const { discovery, jwks } = await keySet(issuer, t.signal);

  // Act
  const token = await issuer.signIn(
    { email: 'someone@example.com', resource: RESOURCE },
    { signal: t.signal },
  );

  // Assert
  const { payload, protectedHeader } = await jwtVerify(
    token.accessToken,
    jwks,
    {
      issuer: issuer.url.href,
      audience: RESOURCE,
      typ: 'at+jwt',
      requiredClaims: ['azp'],
    },
  );
  assert.equal(discovery['issuer'], issuer.url.href);
  assert.equal(protectedHeader.alg, 'RS256');
  assert.equal(payload.azp, issuer.client().href);
  assert.equal(payload['client_id'], 'https://localhost:8443/clients/test');
  assert.equal(payload.sub, 'someone@example.com');
  assert.equal(payload['email'], 'someone@example.com');
  assert.equal(payload['scope'], 'openid email');
  assert.equal(token.scope, 'openid email');
  assert.equal(token.expiresIn, 3600);
  assert.equal(token.refreshToken, undefined);
});

test('an authorization request with no login_hint gets a sign-in page whose POST signs that email in, so a browser of a real client reaches its redirect_uri with a code for the email', async (t) => {
  // Arrange
  await using issuer = await new OidcIssuer({
    environment: process.env,
  }).start(SETTINGS, { signal: t.signal });
  const { discovery, jwks } = await keySet(issuer, t.signal);
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(8).toString('base64url');
  const clientId = issuer.client().href;
  const redirectUri = 'http://127.0.0.1:33418/callback';
  const authorization = new URL(String(discovery['authorization_endpoint']));
  for (const [name, value] of Object.entries({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: 'openid email',
    resource: RESOURCE,
    state,
    code_challenge: hash('sha256', verifier, 'base64url'),
    code_challenge_method: 'S256',
  }))
    authorization.searchParams.set(name, value);
  const browser = fetchCookie(fetch);
  const browse = (url: URL, form?: URLSearchParams) =>
    browser(url, {
      ...(form === undefined ? {} : { method: 'POST', body: form }),
      redirect: 'manual',
      signal: t.signal,
    });
  const location = (response: Response, from: URL) => {
    const target = response.headers.get('location');
    if (target === null || target === '')
      throw new Error(
        `${from.href} answered ${response.status} with no redirect`,
      );
    return new URL(target, from);
  };
  const post = (url: URL, email: string) =>
    browse(url, new URLSearchParams({ email }));

  // Act
  const started = await browse(authorization);
  const interaction = location(started, authorization);
  const page = await browse(interaction);
  const pageHtml = await page.text();
  const empty = await post(interaction, '');
  const emptyHtml = await empty.text();
  const submitted = await post(interaction, 'someone@example.com');
  const resume = location(submitted, interaction);
  const resumed = await browse(resume);
  const callback = location(resumed, resume);
  const exchange = await fetch(String(discovery['token_endpoint']), {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: callback.searchParams.get('code') ?? '',
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
    signal: t.signal,
  });
  const body = await jsonObject(exchange.json());

  // Assert
  assert.equal(page.status, 200);
  assert.match(String(page.headers.get('content-type')), /^text\/html/);
  assert.match(pageHtml, /<input type="email" name="email"[^>]* required/);
  assert.equal(empty.status, 400);
  assert.equal(emptyHtml, pageHtml);
  assert.equal(`${callback.origin}${callback.pathname}`, redirectUri);
  assert.equal(callback.searchParams.get('state'), state);
  assert.equal(exchange.status, 200);
  const { payload } = await jwtVerify(String(body['access_token']), jwks, {
    issuer: issuer.url.href,
    audience: RESOURCE,
    typ: 'at+jwt',
  });
  assert.equal(payload.sub, 'someone@example.com');
  assert.equal(payload['email'], 'someone@example.com');
});

test('the issuer refuses dynamic client registration and a client_id that is not https, and advertises client ID metadata documents', async (t) => {
  // Arrange
  await using issuer = await new OidcIssuer({
    environment: process.env,
  }).start(SETTINGS, { signal: t.signal });
  const { discovery } = await keySet(issuer, t.signal);
  const authorization = new URL(String(discovery['authorization_endpoint']));
  for (const [name, value] of Object.entries({
    client_id: 'http://localhost:8443/clients/test',
    response_type: 'code',
    redirect_uri: 'http://127.0.0.1/callback',
    scope: 'openid email',
    resource: RESOURCE,
    code_challenge: hash('sha256', 'verifier', 'base64url'),
    code_challenge_method: 'S256',
  }))
    authorization.searchParams.set(name, value);

  // Act
  const registration = await fetch(new URL('reg', issuer.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['http://127.0.0.1/callback'] }),
    signal: t.signal,
  });
  const httpClient = authorize(authorization, {
    email: 'someone@example.com',
    signal: t.signal,
  });

  // Assert
  assert.equal(discovery['registration_endpoint'], undefined);
  assert.equal(discovery['client_id_metadata_document_supported'], true);
  assert.equal(registration.status, 404);
  await assert.rejects(httpClient, /answered .* with 400 and no redirect/);
});

test('each origin that a request reaches is an issuer of its own on the one key, and an issuer serves at most 32 origins', async (t) => {
  // Arrange
  await using issuer = await new OidcIssuer({
    environment: process.env,
  }).start(SETTINGS, { signal: t.signal });
  const published = await keySet(issuer, t.signal);
  const aliases = Array.from(
    { length: 31 },
    (_, index) => `issuer-${index}:8080`,
  );

  // Act
  const answers = [];
  for (const alias of aliases)
    answers.push(await discoveryAt(issuer, alias, t.signal));
  const refused = await discoveryAt(issuer, 'one-more:8080', t.signal);
  const known = await discoveryAt(issuer, 'issuer-0:8080', t.signal);

  // Assert
  assert.deepEqual(
    answers.map(({ status, body }) => [status, body['issuer']]),
    aliases.map((alias) => [200, `http://${alias}/`]),
  );
  assert.equal(known.status, 200);
  assert.equal(refused.status, 421);
  assert.match(
    String(refused.body['error_description']),
    /serves at most 32 origins, and http:\/\/one-more:8080 would be one more/,
  );
  const keys = await (
    await fetch(String(published.discovery['jwks_uri']), { signal: t.signal })
  ).json();
  const aliasKeys = await fetch(new URL('jwks', issuer.url), {
    signal: t.signal,
  }).then(async (response) => response.json());
  assert.deepEqual(keys, aliasKeys);
});

test('issueToken signs exactly the claims it is given with the issuer key, so a verifier rejects an expired token, a wrong iss or aud and a missing azp for that reason', async (t) => {
  // Arrange
  await using issuer = await new OidcIssuer({
    environment: process.env,
  }).start(SETTINGS, { signal: t.signal });
  const { jwks } = await keySet(issuer, t.signal);
  const now = Math.floor(Date.now() / 1000);
  const valid = {
    iss: issuer.url.href,
    aud: RESOURCE,
    azp: issuer.client().href,
    sub: 'someone@example.com',
    iat: now,
    exp: now + 60,
  };
  const verify = (token: string) =>
    jwtVerify(token, jwks, {
      issuer: issuer.url.href,
      audience: RESOURCE,
      typ: 'at+jwt',
      requiredClaims: ['azp'],
    });
  const mint = (claims: Record<string, unknown>) =>
    issuer.issueToken(claims, { signal: t.signal });
  const { azp: _azp, ...withoutAzp } = valid;

  // Act
  const token = await mint(valid);
  const expired = await mint({ ...valid, iat: now - 120, exp: now - 60 });
  const wrongIssuer = await mint({ ...valid, iss: 'http://other.test/' });
  const wrongAudience = await mint({ ...valid, aud: 'https://other.test/mcp' });
  const noAzp = await mint(withoutAzp);

  // Assert
  assert.deepEqual((await verify(token)).payload, valid);
  assert.equal(
    decodeProtectedHeader(token).kid,
    decodeProtectedHeader(
      (
        await issuer.signIn(
          { email: 'someone@example.com', resource: RESOURCE },
          { signal: t.signal },
        )
      ).accessToken,
    ).kid,
  );
  await assert.rejects(verify(expired), errors.JWTExpired);
  await assert.rejects(
    verify(wrongIssuer),
    (error) =>
      error instanceof errors.JWTClaimValidationFailed && error.claim === 'iss',
  );
  await assert.rejects(
    verify(wrongAudience),
    (error) =>
      error instanceof errors.JWTClaimValidationFailed && error.claim === 'aud',
  );
  await assert.rejects(
    verify(noAzp),
    (error) =>
      error instanceof errors.JWTClaimValidationFailed && error.claim === 'azp',
  );
});

test('the service of the settings, run as a compose file runs it, is an issuer that authorize completes a client request against', async (t) => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const definition = await new OidcIssuer({
    environment: process.env,
  }).service(
    {
      resources: SETTINGS.resources,
      clients: [
        {
          name: 'claude',
          clientName: 'Claude',
          redirectUris: ['http://localhost/callback'],
        },
      ],
    },
    { signal: t.signal },
  );
  await using service = await testbed.serve(
    {
      Image: definition.image,
      Env: Object.entries(definition.environment).map(
        ([name, value]) => `${name}=${value}`,
      ),
    },
    {
      internalPort: 8080,
      wait: { until: forLogMessage('"event":"issuer.ready"'), timeout: 60_000 },
      signal: t.signal,
    },
  );
  const origin = `http://${service.host}:${service.port}`;
  const discovery = await jsonObject(
    fetch(`${origin}/.well-known/openid-configuration`, {
      signal: t.signal,
    }).then(async (response) => response.json()),
  );
  const state = randomBytes(8).toString('base64url');
  const authorization = new URL(String(discovery['authorization_endpoint']));
  for (const [name, value] of Object.entries({
    client_id: 'https://localhost:8443/clients/claude',
    response_type: 'code',
    redirect_uri: 'http://localhost:33418/callback',
    scope: 'openid email',
    resource: RESOURCE,
    state,
    code_challenge: hash('sha256', 'verifier', 'base64url'),
    code_challenge_method: 'S256',
  }))
    authorization.searchParams.set(name, value);

  // Act
  const callback = await authorize(authorization, {
    email: 'someone@example.com',
    signal: t.signal,
  });

  // Assert
  assert.equal(discovery['issuer'], `${origin}/`);
  assert.equal(callback.origin, 'http://localhost:33418');
  assert.equal(callback.pathname, '/callback');
  assert.equal(callback.searchParams.get('state'), state);
  assert.equal(callback.searchParams.get('iss'), `${origin}/`);
  assert.notEqual(callback.searchParams.get('code') ?? '', '');
});

test('the image, run with settings that hold only resources, serves discovery and signs an email in through its default client document, for an access token of 3600 seconds with no identity claims', async (t) => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const image = await new OidcIssuer({ environment: process.env }).image({
    signal: t.signal,
  });
  const settings = {
    resources: [{ resource: RESOURCE, scopes: ['openid', 'email'] }],
  };
  await using service = await testbed.serve(
    { Image: image, Env: [`OIDC_ISSUER_CONFIG=${JSON.stringify(settings)}`] },
    {
      internalPort: 8080,
      wait: { until: forLogMessage('"event":"issuer.ready"'), timeout: 60_000 },
      signal: t.signal,
    },
  );
  const origin = `http://${service.host}:${service.port}`;
  const discovery = await jsonObject(
    fetch(`${origin}/.well-known/openid-configuration`, {
      signal: t.signal,
    }).then(async (response) => response.json()),
  );
  const clientId = 'https://localhost:8443/clients/test';
  const redirectUri = 'http://localhost:33418/callback';
  const verifier = randomBytes(32).toString('base64url');
  const authorization = new URL(String(discovery['authorization_endpoint']));
  for (const [name, value] of Object.entries({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: 'openid email',
    resource: RESOURCE,
    code_challenge: hash('sha256', verifier, 'base64url'),
    code_challenge_method: 'S256',
  }))
    authorization.searchParams.set(name, value);

  // Act
  const callback = await authorize(authorization, {
    email: 'someone@example.com',
    signal: t.signal,
  });
  const exchange = await fetch(String(discovery['token_endpoint']), {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: callback.searchParams.get('code') ?? '',
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
    signal: t.signal,
  });
  const body = await jsonObject(exchange.json());

  // Assert
  assert.equal(discovery['issuer'], `${origin}/`);
  assert.equal(exchange.status, 200, JSON.stringify(body));
  assert.equal(body['expires_in'], 3600);
  const { payload } = await jwtVerify(
    String(body['access_token']),
    createRemoteJWKSet(new URL(String(discovery['jwks_uri']))),
    { issuer: `${origin}/`, audience: RESOURCE, typ: 'at+jwt' },
  );
  assert.equal(payload.sub, 'someone@example.com');
  assert.equal(payload['azp'], clientId);
  assert.equal(payload['email'], undefined);
});

test('settings with no resources end the container of the image with an error that names OIDC_ISSUER_CONFIG and resources', async (t) => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const image = await new OidcIssuer({ environment: process.env }).image({
    signal: t.signal,
  });

  // Act
  const serving = testbed.serve(
    { Image: image, Env: ['OIDC_ISSUER_CONFIG={"clients":[]}'] },
    {
      internalPort: 8080,
      wait: { until: forLogMessage('"event":"issuer.ready"'), timeout: 60_000 },
      signal: t.signal,
    },
  );

  // Assert
  await assert.rejects(
    serving,
    /Error: OIDC_ISSUER_CONFIG has no list `resources`/,
  );
});

test('settings whose clients are an empty list serve no client document, so the issuer refuses the client_id of the default one', async (t) => {
  // Arrange
  await using issuer = await new OidcIssuer({
    environment: process.env,
  }).start({ ...SETTINGS, clients: [] }, { signal: t.signal });
  const authorization = new URL('auth', issuer.url);
  for (const [name, value] of Object.entries({
    client_id: 'https://localhost:8443/clients/test',
    response_type: 'code',
    redirect_uri: 'http://127.0.0.1/callback',
    scope: 'openid email',
    resource: RESOURCE,
    code_challenge: hash('sha256', 'verifier', 'base64url'),
    code_challenge_method: 'S256',
  }))
    authorization.searchParams.set(name, value);

  // Act
  const signingIn = authorize(authorization, {
    email: 'someone@example.com',
    signal: t.signal,
  });

  // Assert
  await assert.rejects(signingIn, /answered .* with 400 and no redirect/);
  assert.throws(() => issuer.client(), /serves no client document test/);
});

test('signIn signs an email in through a client document of the settings by its name, for a token of the lifetime that the settings give', async (t) => {
  // Arrange
  await using issuer = await new OidcIssuer({
    environment: process.env,
  }).start(
    {
      ...SETTINGS,
      clients: [
        { name: 'claude', redirectUris: ['http://localhost/callback'] },
      ],
      accessTokenTtlSeconds: 120,
    },
    { signal: t.signal },
  );

  // Act
  const token = await issuer.signIn(
    { email: 'someone@example.com', resource: RESOURCE, client: 'claude' },
    { signal: t.signal },
  );

  // Assert
  assert.equal(token.expiresIn, 120);
  assert.equal(
    issuer.client('claude').href,
    'https://localhost:8443/clients/claude',
  );
});

/** Waits until the engine reports the healthcheck of the container healthy, as `docker compose up --wait` does. */
const forHealthy: WaitStrategy<{ container: Container }> = async (
  { container },
  signal,
) => {
  await waitFor(
    async () => {
      const { State } = await container.inspect({ signal });
      assert.equal(State?.Health?.Status, 'healthy');
    },
    { signal, interval: 100 },
  );
};

test('the healthcheck of the image is healthy once the issuer serves discovery, so a compose service can wait on it with up --wait or service_healthy', async (t) => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const definition = await new OidcIssuer({
    environment: process.env,
  }).service(SETTINGS, { signal: t.signal });

  // Act
  await using service = await testbed.serve(
    {
      Image: definition.image,
      Env: Object.entries(definition.environment).map(
        ([name, value]) => `${name}=${value}`,
      ),
    },
    {
      internalPort: 8080,
      wait: { until: forHealthy, timeout: 60_000 },
      signal: t.signal,
    },
  );

  // Assert
  const origin = `http://${service.host}:${service.port}`;
  const response = await fetch(`${origin}/.well-known/openid-configuration`, {
    signal: t.signal,
  });
  assert.equal(response.status, 200);
  const discovery = await jsonObject(response.json());
  assert.equal(discovery['issuer'], `${origin}/`);
});

test('the healthcheck of the image fails while nothing serves discovery, so the container is not healthy before the issuer listens', async (t) => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const definition = await new OidcIssuer({
    environment: process.env,
  }).service(SETTINGS, { signal: t.signal });
  await using service = await testbed.serve(
    { Image: definition.image, Cmd: ['sleep', '300'] },
    { internalPort: 8080, signal: t.signal },
  );
  const { Config } = await service.container.inspect({ signal: t.signal });
  const [form, ...probe] = Config?.Healthcheck?.Test ?? [];
  assert.equal(form, 'CMD');

  // Act
  const { exitCode, output } = await service.container.exec(
    { Cmd: probe },
    { signal: t.signal },
  );

  // Assert
  assert.notEqual(exitCode, 0, output);
  const { State } = await service.container.inspect({ signal: t.signal });
  assert.notEqual(State?.Health?.Status, 'healthy');
});
