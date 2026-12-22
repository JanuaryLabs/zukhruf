# A test OIDC issuer is oidc-provider in an image of the package, and each origin that a request reaches is an issuer

Superseded in part on 2026-12-22 (#8564) for the build lease of item 1: `testbed.image()` builds a missing image with no lease ([ADR 0027](./0027-a-sql-server-with-full-text-search-runs-an-image-that-the-fixture-builds-on-the-engine-from-the-plain-image.md)).

Changed on 2026-12-22 (#9595) for item 4: a request with no `login_hint` gets a sign-in page with one email field, whose POST signs that email in through the same grant as `login_hint`; an empty email gets the page again, with 400. A request with `login_hint` still signs in with no page. A real client such as Claude Code sends no `login_hint`, and Ezz ruled that the image supports a client as production does, where Auth0 shows its sign-in page. The page is the host program's, not oidc-provider's `devInteractions`, which the library marks development-only, asks for a login and then a consent on two pages, and serves `/interaction/:uid` from its own routes, beside the host program's headless path. The rest of the decision stands.

Status: Accepted 2026-12-22 (backlog #9552).

Decision-makers: Ezz, on three splits that the evidence did not decide (2026-12-22): the area also mints arbitrary test tokens ("Yes, like navikt"), a laptop's compose file builds the image from the package ("build: from the package"), and the names (area `@zukhruf/testing/oidc`, `OidcIssuer`, `start`, `image`, `signIn`, `authorize`, `OIDC_ISSUER_CONFIG`, the client document `test`, `identityClaims`: "Keep these"). The semantic-layer session of 2026-12-22, on the rest, from the design and the probes below.

Four repositories hand-build an issuer for their tests: a jose key, a JWKS route or stub, and `SignJWT` (semantic-layer `packages/mcp/src/index.test.ts`, gi-backend `apps/api/src/mcp/auth.integration.test.ts`, text2sql `apps/backend/src/testing/provider-signing-key.ts`, virtual-care `apps/backend/src/routes/invoice.route.test.ts`). None of them runs a sign-in, so none proves a verifier against a real authorization server, and an MCP client in a compose stack cannot sign in at all. ADR 0016 sends such a helper into an area: three repositories have its knowledge, and it uses no mock.

The leaders: navikt's mock-oauth2-server and Testcontainers' Keycloak module run a container, name the issuer from the URL the request reached, and give a token helper on the handle (navikt `issueToken`, Keycloak `getAccessToken`). Only oidc-provider and Keycloak support CIMD; Keycloak starts in seconds, oidc-provider in about 0.3 s.

## Decision

`@zukhruf/testing/oidc` gives `OidcIssuer`, whose image runs panva's oidc-provider 9.16.2 behind a host program of the package.

1. **The image is built on the engine from its build context in the package.** The context is the folder `src/oidc/issuer.image/`: its `Dockerfile` (`node:lts-alpine` by digest), `image.package.json` and `image.package-lock.json` (the image's own dependencies: oidc-provider, jose, selfsigned and undici, installed by `npm ci`; the manifest is not named `package.json`, which lint would read as a manifest of the package) and the program `host.mjs`. The tag holds the hash of the four files, and `testbed.image()` builds it once under the build lease, as the Full-Text Search image of SQL Server is built (ADR 0027, ADR 0051). The dependencies belong to the image, not to the package: a consumer installs none of them. `build` copies each `<name>.image/` folder of the package into `dist` at the same path, so a compose file builds the same image with `build: node_modules/@zukhruf/testing/dist/oidc/issuer.image`. A build context is a concept of `@zukhruf/eslint`'s policy: its code runs in the image and its imports are its own manifest's, so `island/dependency-checks` and the library rules of `island/recommended` skip it. The service that a compose file runs is `issuer.service(settings)`: the tag of `image()` and the environment `{ OIDC_ISSUER_CONFIG }`, which `start()` runs too.
2. **Each origin that a request reaches is an issuer.** The host program keeps one `Provider` for each origin, from the request's `Host`, all on one key. A token's `iss` is then the origin its client used: the published port from a test process, a network alias in a compose stack. The published port is known only after the start, so a fixed issuer could not name it. One issuer serves at most 32 origins: each origin is a Provider with its own caches, so a client could otherwise grow the map with each `Host` it sends. A request from one more origin answers 421 with an `invalid_request` that names the cap.
3. **CIMD on, DCR off.** The issuer serves the client documents of its settings on a second listener, `https://localhost:8443/clients/<name>`, with a certificate made at start. Its fetch sends only that origin through an undici `Agent` that trusts exactly that certificate; every other URL keeps oidc-provider's guard against private addresses. A document is a native client, so a loopback redirect URI matches on any port. `features.clientIdMetadataDocument.ack` is `draft-03`, the version that 9.16.2 implements.
4. **Tokens.** One RS256 key for each start, whose kid is its RFC 7638 thumbprint. An access token is an RFC 9068 JWT for one RFC 8707 resource, with `azp` and the resource's `identityClaims`. Any email signs in through `login_hint`, with no page; `sub` is the email.
5. **A test-only route mints any token.** `POST /test/tokens` signs exactly the claims of its body with the issuer's key and kid, as `issueToken()` sends them, so a test makes the tokens that a verifier must refuse.

## Considered Options

- **Keycloak.** CIMD through a client policy, but a start of seconds, and a hang through the host gateway when the document lived in a second container (semantic-layer report 8, F14a).
- **A fixed `ISSUER` variable.** The published port is unknown before the start.
- **A shared server (`reuse()`).** The issuer keeps its sessions in memory and makes a key for each start, and a start of 0.3 s needs no sharing.
- **The host program in TypeScript.** Its typecheck would need the image's dependencies in the package.
- **A document answered from memory inside `fetch`.** It skips the HTTP fetch and the cache headers that the CIMD draft names.
- **An unbounded map of origins.** Any `Host` makes a Provider.
- **A registry image.** A second release channel; the package's files already build the same image.

## Consequences

A host's verifier tests run against a real authorization code flow with PKCE, CIMD and resource indicators, and its rejection tests sign their tokens with the same key. Each `start()` costs one container of about 0.3 s after the first build of the image. Key rotation, DCR, confidential clients, consent and logout are out: a host that needs them waits for a consumer that tests them. A JWKS that fails and an unreachable issuer stay msw handlers (ADR 0010). A code issued at one origin may be redeemable at another, since the Providers share oidc-provider's in-memory store; nothing tests it.

## Confirmation

- `src/oidc/oidc-issuer.integration.test.ts`, green on 2026-12-22 against a local engine: a sign-in through `test` whose token jose verifies against discovery's `jwks_uri` (iss, aud, azp, client_id, sub, email, scope, `typ`); DCR refused (no `registration_endpoint`, `POST /reg` 404) and an `http` client_id refused; 31 aliases each an issuer of their own, the 33rd origin refused with 421 and a known origin still served; `issueToken`'s expired, wrong-`iss`, wrong-`aud` and no-`azp` tokens rejected by jose for that claim; a service of `service()` completing an authorization of a second client document through `authorize()`.
- The probes of 2026-12-22 (semantic-layer #9505, `zukhruf-9552-probes.md`): one Provider per origin on one key issued `iss` equal to the origin reached, from the published port and from a compose alias; the pinned CIMD fetch passed while a decoy on loopback was refused by the guard; `draft-00` throws in 9.16.2 and `draft-03` constructs (`lib/helpers/features.js:47`).
- oidc-provider 9.16.2: the guard is a dispatcher of each fetch (`lib/helpers/fetch_request.js:211-255`), a loopback redirect matches on any port only for a native client (`lib/models/client.js:485-498`), and `registration_endpoint` is in discovery only when registration is on (`lib/actions/discovery.js:22`).
- navikt mock-oauth2-server README: "The `iss` claim is built from the host used to call the server", and `issueToken`.
