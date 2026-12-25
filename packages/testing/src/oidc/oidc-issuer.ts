import { hash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import fetchCookie from 'fetch-cookie';
import { generate } from 'selfsigned';

import type { CancelOptions } from '@zukhruf/docker';

import { type DedicatedServer, urlHost } from '../docker/service-container.ts';
import { DockerTestbed, type DockerTestbedOptions } from '../docker/testbed.ts';
import { forLogMessage } from '../docker/wait-strategy.ts';

export type {
  DedicatedServer,
  ServiceContainer,
} from '../docker/service-container.ts';
export type { DockerTestbedOptions } from '../docker/testbed.ts';

/** An account claim that a resource can copy into its access tokens; each takes the email that signed in. */
export type IdentityClaim = 'email' | 'email_verified' | 'name';

/** RFC 8707: a resource server that the issuer mints access tokens for. */
export interface ResourceServer {
  /** The resource indicator, exactly as clients send it: the `aud` of its access tokens. */
  readonly resource: string;
  /** The scopes this resource takes: a token carries the asked ones that are in this list. */
  readonly scopes: readonly string[];
  /** The account claims copied into its access tokens (RFC 9068, section 2.2.2); none when absent. */
  readonly identityClaims?: readonly IdentityClaim[];
}

/** A Client ID Metadata Document that the issuer serves at `https://localhost:8443/clients/<name>`, as a native client. */
export interface ClientMetadataDocument {
  readonly name: string;
  /** Its redirect URIs; a loopback http URI matches on any port. The first is the one signIn uses. */
  readonly redirectUris: readonly [string, ...string[]];
  readonly clientName?: string;
}

export interface OidcIssuerSettings {
  readonly resources: readonly ResourceServer[];
  /** The client documents; by default one, `test`, that redirects to http://127.0.0.1/callback and http://localhost/callback. */
  readonly clients?: readonly ClientMetadataDocument[];
  /** The lifetime of an access token; 3600 by default. */
  readonly accessTokenTtlSeconds?: number;
}

export interface TokenRequest {
  /** Any address: the sign-in makes its account, whose `sub` is the address. */
  readonly email: string;
  /** One of the resources of the settings. */
  readonly resource: string;
  /** The scopes to ask for; by default those of the resource. */
  readonly scope?: string;
  /** The name of a client document of the settings; `test` by default. */
  readonly client?: string;
}

export interface TokenResponse {
  readonly accessToken: string;
  /** When the scope has offline_access. */
  readonly refreshToken?: string;
  readonly expiresIn: number;
  readonly scope: string;
}

export interface AuthorizeOptions extends CancelOptions {
  /** Who signs in: the authorization request's login_hint. */
  readonly email: string;
  /** What reaches the issuer: a stack's ingress fetch in a stack; the global fetch by default. */
  readonly fetch?: typeof globalThis.fetch;
}

// A type alias, because an interface has no implicit index signature and a Compose service type asks for one.
/** An issuer as a compose service runs it: the image and its environment. */
export type OidcIssuerService = {
  /** The tag of the image on the engine. */
  readonly image: string;
  /** The environment of the service: `OIDC_ISSUER_CONFIG`, the settings, and `OIDC_ISSUER_TLS` of a secure service. */
  readonly environment: Readonly<Record<string, string>>;
};

/** An issuer that serves https alone under its service name on the network, for a client that refuses plain http. */
export interface SecureOidcIssuerService extends OidcIssuerService {
  /** The issuer as each party of the network names it, `https://<name>:8443/`: the `iss` of its tokens. */
  readonly url: URL;
  /** The PEM that a client of the issuer trusts, such as through `NODE_EXTRA_CA_CERTS`. Its key is in `environment`. */
  readonly certificate: string;
}

/** A started issuer, which its disposal removes. */
export interface StartedOidcIssuer extends AsyncDisposable {
  /** The issuer identifier from this machine, `http://<engine host>:<port>/`: the `iss` of its tokens. */
  readonly url: URL;
  readonly server: DedicatedServer;
  /** The client_id URL of a client document of the settings; `test` by default. */
  client(name?: string): URL;
  /** A whole authorization code flow with PKCE, signed in as `email` through login_hint, then the token request with `resource`. */
  signIn(request: TokenRequest, cancel?: CancelOptions): Promise<TokenResponse>;
  /**
   * Signs exactly `claims` with the issuer's key, as an RFC 9068 access token
   * (`typ: at+jwt`, RS256, the key's kid), through the image's test-only
   * route: an expired token, a wrong `iss` or `aud`, a missing `azp`.
   */
  issueToken(
    claims: Readonly<Record<string, unknown>>,
    cancel?: CancelOptions,
  ): Promise<string>;
}

/** The issuer's port in its container. */
const PORT = 8080;

/** The https port in its container: the client documents, and a secure service's issuer. */
const HTTPS_PORT = 8443;

/** The origin where the issuer serves its client documents to itself. */
const DOCUMENTS_ORIGIN = `https://localhost:${HTTPS_PORT}`;

/** How far in the past a certificate starts: an engine on another machine can have a slower clock. */
const CERTIFICATE_BACKDATE_MS = 60 * 60 * 1000;

/** The most redirects that one authorization follows before it reaches the client. */
const MAX_REDIRECTS = 10;

/** The build context of the image, which the build copies into dist beside this module. */
const CONTEXT = new URL('issuer.image/', import.meta.url);

/** The Dockerfile of the image, in its build context. */
const DOCKERFILE = 'Dockerfile';

/** The other files of the image's build context. */
const CONTEXT_FILES = [
  'image.package.json',
  'image.package-lock.json',
  'host.mjs',
] as const;

/** The client documents that a started issuer serves. The host program fills the default, so they come from it. */
interface ServedClients {
  /** The name of the document that a call with no name means. */
  readonly defaultClient: string;
  readonly clients: readonly ClientMetadataDocument[];
}

function isServedClients(body: unknown): body is ServedClients {
  return (
    typeof body === 'object' &&
    body !== null &&
    'defaultClient' in body &&
    typeof body.defaultClient === 'string' &&
    'clients' in body &&
    Array.isArray(body.clients)
  );
}

/**
 * Makes a self-signed certificate of the service `name`, and its key, as PEM.
 * It also names localhost, where the issuer fetches its own client documents.
 */
async function selfSigned(
  name: string,
  clock: { readonly Date: { now(): number } },
): Promise<{ certificate: string; key: string }> {
  const { cert, private: key } = await generate(
    // Not the name: Node finds a trusted certificate by its subject, so two of one subject hide each other.
    [{ name: 'commonName', value: randomUUID() }],
    {
      keyType: 'ec',
      algorithm: 'sha256',
      notBeforeDate: new Date(clock.Date.now() - CERTIFICATE_BACKDATE_MS),
      extensions: [
        {
          name: 'subjectAltName',
          altNames: [
            { type: 2, value: name },
            { type: 2, value: 'localhost' },
          ],
        },
      ],
    },
  );
  return { certificate: cert, key };
}

/** Reads the client documents of the issuer at `url` from the image's test-only route. */
async function servedClients(
  url: URL,
  cancel: CancelOptions,
): Promise<ServedClients> {
  const response = await fetch(new URL('test/clients', url), cancel);
  const body: unknown = await response.json();
  if (!response.ok || !isServedClients(body))
    throw new Error(
      `The issuer's test-only clients route answered ${response.status}: ${JSON.stringify(body)}`,
    );
  return body;
}

/**
 * A test OAuth 2.1 and OpenID Connect issuer: panva's oidc-provider in a
 * container that the package builds on the engine. CIMD is on and DCR off,
 * access tokens are RFC 9068 JWTs for one RFC 8707 resource, and any email
 * signs in: through login_hint with no page, or through the sign-in page that
 * a request with no login_hint gets, as a browser of a real client does.
 */
export class OidcIssuer {
  readonly #docker: DockerTestbed;

  constructor({ environment }: DockerTestbedOptions) {
    this.#docker = new DockerTestbed({ environment });
  }

  /**
   * The service of an issuer for `settings`, as a compose file or start()
   * runs it: the tag of image(), which builds it unless the engine has it, and
   * the environment that carries the settings. The signal ends each wait of
   * the call.
   */
  async service(
    settings: OidcIssuerSettings,
    cancel: CancelOptions = {},
  ): Promise<OidcIssuerService> {
    return {
      image: await this.image(cancel),
      environment: { OIDC_ISSUER_CONFIG: JSON.stringify(settings) },
    };
  }

  /**
   * The service of an issuer that only https reaches, at `https://<name>:8443/`:
   * `name` is the service's name on its network. Each call makes a certificate
   * for `name` before anything starts, so that a client that starts with the
   * issuer can already trust it. The signal ends each wait of the call.
   */
  async secureService(
    name: string,
    settings: OidcIssuerSettings,
    cancel: CancelOptions = {},
  ): Promise<SecureOidcIssuerService> {
    const { image, environment } = await this.service(settings, cancel);
    const { certificate, key } = await selfSigned(name, globalThis);
    return {
      image,
      environment: {
        ...environment,
        OIDC_ISSUER_TLS: JSON.stringify({ certificate, key }),
      },
      url: new URL(`https://${name}:${HTTPS_PORT}/`),
      certificate,
    };
  }

  /**
   * Builds the image of the issuer on the engine, unless the engine has it,
   * and gives its tag. The tag holds the hash of the image's files, so a new
   * base, lockfile or host program gives a new tag. The build pulls its base
   * first, as the image of SqlServer does (ADR 0027). The signal ends each
   * wait of the call.
   */
  async image(cancel: CancelOptions = {}): Promise<string> {
    const read = (path: string) =>
      readFile(new URL(path, CONTEXT), { encoding: 'utf8', ...cancel });
    const dockerfile = await read(DOCKERFILE);
    const files = [
      { path: DOCKERFILE, data: dockerfile },
      ...(await Promise.all(
        CONTEXT_FILES.map(async (path) => ({ path, data: await read(path) })),
      )),
    ];
    const base = /^FROM (\S+)$/m.exec(dockerfile)?.[1];
    if (base === undefined)
      throw new Error(`${new URL(DOCKERFILE, CONTEXT).href} has no FROM line`);
    const digest = hash(
      'sha256',
      files.map(({ path, data }) => `${path}\0${data}`).join('\0'),
    );
    const tag = `zukhruf-testing-oidc:${digest.slice(0, 12)}`;
    await this.#docker.image(
      tag,
      async (client, building) => {
        await client.images.pull(base, building);
        return client.images.build(
          { files },
          { t: tag, dockerfile: DOCKERFILE, ...building },
        );
      },
      cancel,
    );
    return tag;
  }

  /** Starts a dedicated issuer, which its disposal removes. The signal ends each wait of the call. */
  async start(
    settings: OidcIssuerSettings,
    cancel: CancelOptions = {},
  ): Promise<StartedOidcIssuer> {
    const service = await this.service(settings, cancel);
    await using starting = new AsyncDisposableStack();
    const server = starting.use(
      await this.#docker.serve(
        {
          Image: service.image,
          Env: Object.entries(service.environment).map(
            ([name, value]) => `${name}=${value}`,
          ),
        },
        {
          internalPort: PORT,
          wait: {
            until: forLogMessage('"event":"issuer.ready"'),
            timeout: 60_000,
          },
          ...cancel,
        },
      ),
    );
    const url = new URL(`http://${urlHost(server.host)}:${server.port}/`);
    const served = await servedClients(url, cancel);
    starting.move();
    return new Started(server, url, settings.resources, served);
  }
}

class Started implements StartedOidcIssuer {
  readonly url: URL;
  readonly server: DedicatedServer;
  readonly #resources: readonly ResourceServer[];
  readonly #served: ServedClients;

  constructor(
    server: DedicatedServer,
    url: URL,
    resources: readonly ResourceServer[],
    served: ServedClients,
  ) {
    this.server = server;
    this.url = url;
    this.#resources = resources;
    this.#served = served;
  }

  client(name = this.#served.defaultClient): URL {
    return new URL(`/clients/${this.#document(name).name}`, DOCUMENTS_ORIGIN);
  }

  async signIn(
    request: TokenRequest,
    cancel: CancelOptions = {},
  ): Promise<TokenResponse> {
    const document = this.#document(
      request.client ?? this.#served.defaultClient,
    );
    const resource = this.#resources.find(
      (server) => server.resource === request.resource,
    );
    if (resource === undefined)
      throw new Error(
        `The issuer has no resource ${request.resource}: its settings name ${this.#resources.map((server) => server.resource).join(', ')}`,
      );
    const scope = request.scope ?? resource.scopes.join(' ');
    const clientId = this.client(document.name).href;
    const [redirectUri] = document.redirectUris;
    const discovery = await this.#discovery(cancel);
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(16).toString('base64url');
    const authorization = new URL(discovery.authorization_endpoint);
    for (const [name, value] of Object.entries({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope,
      resource: resource.resource,
      state,
      code_challenge: hash('sha256', verifier, 'base64url'),
      code_challenge_method: 'S256',
    }))
      authorization.searchParams.set(name, value);
    const callback = await authorize(authorization, {
      email: request.email,
      ...cancel,
    });
    const error = callback.searchParams.get('error');
    if (error !== null)
      throw new Error(
        `The issuer refused the sign-in of ${request.email}: ${error}, ${String(callback.searchParams.get('error_description'))}`,
      );
    const code = callback.searchParams.get('code');
    if (code === null || callback.searchParams.get('state') !== state)
      throw new Error(
        `The issuer redirected to ${callback.href}, which holds no code for this sign-in`,
      );
    const response = await fetch(discovery.token_endpoint, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: resource.resource,
      }),
      ...cancel,
    });
    const body: unknown = await response.json();
    if (!response.ok || !isTokenBody(body))
      throw new Error(
        `The token request of ${request.email} got ${response.status}: ${JSON.stringify(body)}`,
      );
    return {
      accessToken: body.access_token,
      ...(body.refresh_token === undefined
        ? {}
        : { refreshToken: body.refresh_token }),
      expiresIn: body.expires_in,
      scope: body.scope,
    };
  }

  async issueToken(
    claims: Readonly<Record<string, unknown>>,
    cancel: CancelOptions = {},
  ): Promise<string> {
    const response = await fetch(new URL('test/tokens', this.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ claims }),
      ...cancel,
    });
    if (!response.ok)
      throw new Error(
        `The issuer's test-only token route answered ${response.status}: ${await response.text()}`,
      );
    const body: unknown = await response.json();
    if (
      typeof body !== 'object' ||
      body === null ||
      !('token' in body) ||
      typeof body.token !== 'string'
    )
      throw new Error(
        `The issuer's test-only token route gave no token: ${JSON.stringify(body)}`,
      );
    return body.token;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.server.cleanup();
  }

  #document(name: string): ClientMetadataDocument {
    const document = this.#served.clients.find(
      (client) => client.name === name,
    );
    if (document === undefined)
      throw new Error(
        `The issuer serves no client document ${name}: its settings name ${this.#served.clients.map((client) => client.name).join(', ')}`,
      );
    return document;
  }

  async #discovery(
    cancel: CancelOptions,
  ): Promise<{ authorization_endpoint: string; token_endpoint: string }> {
    const response = await fetch(
      new URL('.well-known/openid-configuration', this.url),
      cancel,
    );
    const body: unknown = await response.json();
    if (
      !response.ok ||
      typeof body !== 'object' ||
      body === null ||
      !('authorization_endpoint' in body) ||
      typeof body.authorization_endpoint !== 'string' ||
      !('token_endpoint' in body) ||
      typeof body.token_endpoint !== 'string'
    )
      throw new Error(
        `The discovery of ${this.url.href} answered ${response.status}: ${JSON.stringify(body)}`,
      );
    return {
      authorization_endpoint: body.authorization_endpoint,
      token_endpoint: body.token_endpoint,
    };
  }
}

interface TokenBody {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope: string;
}

function isTokenBody(body: unknown): body is TokenBody {
  return (
    typeof body === 'object' &&
    body !== null &&
    'access_token' in body &&
    typeof body.access_token === 'string' &&
    'expires_in' in body &&
    typeof body.expires_in === 'number' &&
    'scope' in body &&
    typeof body.scope === 'string' &&
    (!('refresh_token' in body) || typeof body.refresh_token === 'string')
  );
}

/**
 * Completes an authorization request that a client, such as the MCP SDK,
 * built: adds `login_hint=email`, follows the issuer's redirects with their
 * cookies, and gives the first redirect that leaves the issuer's origin, to
 * the client's redirect_uri with `code`, `state` and `iss`.
 */
export async function authorize(
  authorizationUrl: URL,
  { email, fetch = globalThis.fetch, ...cancel }: AuthorizeOptions,
): Promise<URL> {
  const start = new URL(authorizationUrl);
  start.searchParams.set('login_hint', email);
  const browse = fetchCookie(fetch);
  let next = start;
  for (let redirect = 0; redirect < MAX_REDIRECTS; redirect++) {
    const response = await browse(next, { redirect: 'manual', ...cancel });
    const location = response.headers.get('location');
    if (location === null)
      throw new Error(
        `The issuer answered ${next.href} with ${response.status} and no redirect: ${await response.text()}`,
      );
    await response.body?.cancel();
    next = new URL(location, next);
    if (next.origin !== start.origin) return next;
  }
  throw new Error(
    `The authorization of ${email} did not leave the issuer after ${MAX_REDIRECTS} redirects`,
  );
}
