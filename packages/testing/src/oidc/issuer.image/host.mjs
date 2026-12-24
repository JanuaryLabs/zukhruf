// The program of the image of @zukhruf/testing/oidc. It runs in its container
// only: OidcIssuer builds the image with it (the Dockerfile beside it), and
// its dependencies are those of image.package.json, never the package's.
//
// One oidc-provider Provider for each origin that a request reaches, all on
// one key, so a token's `iss` is the origin its client used: the published
// port from a test process, a network alias in a compose stack. A second
// listener serves the client ID metadata documents of the settings over https
// with a certificate made at start, which only the issuer's own document
// fetch trusts; every other URL keeps oidc-provider's SSRF guard. A
// test-only route signs any claims with the same key (navikt's issueToken).
//
// With OIDC_ISSUER_TLS, the JSON of a PEM certificate and its key from
// OidcIssuer.secureService(), the second listener serves the issuers too, by
// the request's Host, and the first one only the healthcheck, on loopback.
//
// Settings: OIDC_ISSUER_CONFIG, the JSON of OidcIssuerSettings, from a compose
// file or from OidcIssuer.service(). Only `resources` is required: this
// program holds the default of every other setting, and OidcIssuer reads the
// client documents back from the test-only route /test/clients.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

import { SignJWT, calculateJwkThumbprint, importJWK } from 'jose';
import Provider, { errors } from 'oidc-provider';
import selfsigned from 'selfsigned';
import { Agent } from 'undici';

/** The port of the issuer. */
const PORT = 8080;

/** The https port: the client documents, for the container itself, and the issuer of a secure service. */
const HTTPS_PORT = 8443;

/** The origin of the client documents: an https client_id needs a host name, and the certificate names it. */
const DOCUMENTS_ORIGIN = `https://localhost:${HTTPS_PORT}`;

/**
 * The most origins that one issuer serves. Each origin is a Provider with its
 * own caches, made on its first request from the request's Host, so a client
 * could otherwise grow the map with each Host it sends.
 */
const MAX_ORIGINS = 32;

/** The scopes of OpenID Connect that every resource can be asked with. */
const OIDC_SCOPES = ['openid', 'offline_access'];

/** The account claims that a resource can copy into its access tokens. */
const IDENTITY_CLAIMS = {
  email: (email) => email,
  email_verified: () => true,
  name: (email) => email,
};

/** The client document of settings that give no `clients`. */
const TEST_CLIENT = {
  name: 'test',
  redirectUris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
};

const log = (event, fields) =>
  console.log(JSON.stringify({ event, ...fields }));

const json = process.env.OIDC_ISSUER_CONFIG;
if (json === undefined)
  throw new Error(
    'OIDC_ISSUER_CONFIG is not set: give it the JSON of the settings, with `resources`',
  );
const given = JSON.parse(json);
if (!Array.isArray(given?.resources))
  throw new Error(
    'OIDC_ISSUER_CONFIG has no list `resources`: name each resource server that the issuer mints access tokens for, as {"resources":[{"resource":"http://127.0.0.1:3000/mcp","scopes":["openid","email"]}]}',
  );
const settings = {
  resources: given.resources.map((resource) => ({
    ...resource,
    identityClaims: resource.identityClaims ?? [],
  })),
  clients: given.clients ?? [TEST_CLIENT],
  accessTokenTtlSeconds: given.accessTokenTtlSeconds ?? 3600,
};
const resources = new Map(
  settings.resources.map((resource) => [resource.resource, resource]),
);
const clients = new Map(
  settings.clients.map((client) => [client.name, client]),
);

// One RS256 key for each start, whose kid is its RFC 7638 thumbprint.
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const exported = privateKey.export({ format: 'jwk' });
const jwk = {
  ...exported,
  alg: 'RS256',
  use: 'sig',
  kid: await calculateJwkThumbprint(exported),
};
const signingKey = await importJWK(jwk, 'RS256');

/** The certificate of the documents alone, which only this program trusts. */
async function documentsCertificate() {
  const { cert, private: key } = await selfsigned.generate(
    [{ name: 'commonName', value: 'localhost' }],
    {
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] },
      ],
    },
  );
  return { certificate: cert, key };
}

const givenTls = process.env.OIDC_ISSUER_TLS;
const secure = givenTls !== undefined;
const { certificate, key } = secure
  ? JSON.parse(givenTls)
  : await documentsCertificate();
const pinned = new Agent({ connect: { ca: certificate } });

/**
 * oidc-provider's fetch of a client document. The issuer's own origin goes
 * through an agent that trusts its one certificate, in place of the guarded
 * dispatcher; every other URL keeps the SSRF guard that oidc-provider set.
 */
const documentFetch = (url, options) =>
  new URL(url).origin === DOCUMENTS_ORIGIN
    ? fetch(url, { ...options, dispatcher: pinned })
    : fetch(url, options);

const clientDocument = (client) => ({
  client_id: `${DOCUMENTS_ORIGIN}/clients/${client.name}`,
  client_name: client.clientName,
  // A loopback redirect matches on any port only for a native client.
  application_type: 'native',
  redirect_uris: client.redirectUris,
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
});

const scopes = [
  ...new Set([
    ...OIDC_SCOPES,
    ...settings.resources.flatMap((resource) => resource.scopes),
  ]),
];
const cookieKeys = [randomBytes(32).toString('base64url')];

/**
 * The origin of the container's own requests, its healthcheck's: an issuer
 * made before the listener opens, outside the cap of MAX_ORIGINS, so that the
 * check takes no origin of a client.
 */
const OWN_ORIGIN = `http://127.0.0.1:${PORT}`;

/** The issuers of the origins of clients, by origin. */
const providers = new Map();

/** The issuer of a client's origin, made on its first request; undefined when the issuer serves MAX_ORIGINS others. */
function providerFor(origin) {
  const known = providers.get(origin);
  if (known !== undefined) return known;
  if (providers.size >= MAX_ORIGINS) return undefined;
  const provider = createProvider(origin);
  providers.set(origin, provider);
  log('provider.created', { origin, providers: providers.size });
  return provider;
}

function createProvider(origin) {
  const provider = new Provider(`${origin}/`, {
    jwks: { keys: [jwk] },
    clients: [],
    scopes,
    claims: {
      openid: ['sub'],
      email: ['email', 'email_verified'],
      profile: ['name'],
    },
    findAccount: (_ctx, id) => ({
      accountId: id,
      claims: () => ({ sub: id, email: id, email_verified: true, name: id }),
    }),
    pkce: { required: () => true },
    cookies: { keys: cookieKeys },
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: false },
      clientIdMetadataDocument: { enabled: true, ack: 'draft-03' },
      resourceIndicators: {
        enabled: true,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, indicator) => {
          const resource = resources.get(indicator);
          if (resource === undefined)
            throw new errors.InvalidTarget(
              `the issuer has no resource ${indicator}`,
            );
          return {
            scope: resource.scopes.join(' '),
            audience: resource.resource,
            accessTokenTTL: settings.accessTokenTtlSeconds,
            accessTokenFormat: 'jwt',
            jwt: { sign: { alg: 'RS256' } },
          };
        },
      },
    },
    extraTokenClaims: (_ctx, token) => {
      if (token.kind !== 'AccessToken' || token.resourceServer === undefined)
        return undefined;
      const resource = resources.get(token.resourceServer.audience);
      return {
        azp: token.clientId,
        ...Object.fromEntries(
          resource.identityClaims.map((claim) => [
            claim,
            IDENTITY_CLAIMS[claim](token.accountId),
          ]),
        ),
      };
    },
    fetch: documentFetch,
    ttl: { AccessToken: settings.accessTokenTtlSeconds },
  });
  for (const name of ['authorization.error', 'grant.error', 'server_error'])
    provider.on(name, (_ctx, error) => {
      const chain = [];
      for (let cause = error; cause !== undefined; cause = cause.cause)
        chain.push({
          name: cause.name,
          message: cause.message,
          description: cause.error_description,
        });
      log(name, { origin, chain });
    });
  return provider;
}

const own = createProvider(OWN_ORIGIN);

/**
 * The sign-in page of a request with no login_hint, as a browser gets it from
 * a production authorization server: one email field, posted to the same
 * interaction URL. It echoes nothing of the request.
 */
const SIGN_IN_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Sign in</title></head>
<body>
<form method="post">
<label>Email <input type="email" name="email" autocomplete="email" required autofocus></label>
<button type="submit">Sign in</button>
</form>
</body>
</html>
`;

function signInPage(response, status) {
  response.statusCode = status;
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.end(SIGN_IN_PAGE);
}

/**
 * The interaction of a sign-in. A request with login_hint signs it in with no
 * page; any other request gets the sign-in page, and its POST signs in the
 * email of the form. An empty email gets the page again, with 400.
 */
async function interaction(provider, request, response) {
  const details = await provider.interactionDetails(request, response);
  if (request.method === 'POST') {
    const form = new URLSearchParams(await new Response(request).text());
    const email = form.get('email')?.trim();
    if (!email) return signInPage(response, 400);
    return signIn(provider, request, response, details.params, email);
  }
  const { login_hint: email } = details.params;
  if (email === undefined) return signInPage(response, 200);
  return signIn(provider, request, response, details.params, email);
}

/** Finishes the interaction as `email`: the grant holds what the authorization request asked for. */
async function signIn(provider, request, response, params, email) {
  const { client_id, scope, resource } = params;
  const grant = new provider.Grant({ accountId: email, clientId: client_id });
  grant.addOIDCScope(scope);
  if (resource !== undefined) grant.addResourceScope(resource, scope);
  const grantId = await grant.save();
  await provider.interactionFinished(
    request,
    response,
    { login: { accountId: email }, consent: { grantId } },
    { mergeWithLastSubmission: false },
  );
}

/** The test-only route: signs exactly the claims of the body with the issuer's key. */
async function testToken(request, response) {
  const { claims } = JSON.parse(await new Response(request).text());
  const token = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: jwk.kid })
    .sign(signingKey);
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ token }));
}

/** The test-only route of the client documents that the issuer serves, and the name of the default one. */
function testClients(response) {
  response.setHeader('content-type', 'application/json');
  response.end(
    JSON.stringify({
      defaultClient: TEST_CLIENT.name,
      clients: settings.clients,
    }),
  );
}

function refuse(response, status, description) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(
    JSON.stringify({
      error: 'invalid_request',
      error_description: description,
    }),
  );
}

/** Serves the issuer of the origin that a request reached over `scheme`. */
const serveIssuer = (scheme) => (request, response) => {
  // Before the origins, so that OidcIssuer.start() takes none of the cap.
  if (request.method === 'GET' && request.url === '/test/clients')
    return testClients(response);
  const { host } = request.headers;
  if (host === undefined)
    return refuse(response, 400, 'The request has no Host header');
  const origin = `${scheme}://${host}`;
  const provider = origin === OWN_ORIGIN ? own : providerFor(origin);
  if (provider === undefined) {
    log('origin.refused', { origin, providers: providers.size });
    return refuse(
      response,
      421,
      `The test issuer serves at most ${MAX_ORIGINS} origins, and ${origin} would be one more`,
    );
  }
  const fail = (error) => {
    log('request.failed', { origin, url: request.url, error: String(error) });
    response.statusCode = 500;
    response.end(String(error));
  };
  if (request.url.startsWith('/interaction/'))
    return interaction(provider, request, response).catch(fail);
  if (request.method === 'POST' && request.url === '/test/tokens')
    return testToken(request, response).catch(fail);
  return provider.callback()(request, response);
};

function serveDocument(request, response) {
  const name = /^\/clients\/([^/?#]+)$/.exec(request.url)?.[1];
  const client = name === undefined ? undefined : clients.get(name);
  if (client === undefined) {
    response.statusCode = 404;
    response.end();
    return;
  }
  response.setHeader('content-type', 'application/json');
  // oidc-provider caches a document for at least 30 seconds.
  response.setHeader('cache-control', 'max-age=30');
  response.end(JSON.stringify(clientDocument(client)));
}

const serveSecureIssuer = serveIssuer('https');

/** The https listener of a secure service: the documents and the issuer. */
function serveSecure(request, response) {
  if (`https://${request.headers.host}` === DOCUMENTS_ORIGIN)
    return serveDocument(request, response);
  return serveSecureIssuer(request, response);
}

const overHttp = createServer(serveIssuer('http'));
const overHttps = createHttpsServer(
  { key, cert: certificate },
  secure ? serveSecure : serveDocument,
);

// https first: the healthcheck asks over http, so it passes only when both listen.
await new Promise((resolve) =>
  overHttps.listen(HTTPS_PORT, '0.0.0.0', resolve),
);
// A secure service on plain http too would mint tokens with a second `iss`.
await new Promise((resolve) =>
  overHttp.listen(PORT, secure ? '127.0.0.1' : '0.0.0.0', resolve),
);
log('issuer.ready', { port: secure ? HTTPS_PORT : PORT, kid: jwk.kid });
