# The route template stands for the address of a request

Status: Accepted 2026-12-29 (backlog #11962).

Decision-makers: Ezz ("go, log the route instead of the real address", 2026-12-29).

evlog writes the address of a request, without its query string, as the `path` of the wide event. An address can hold a secret. better-auth's `GET /reset-password/:token` only looks the token up and redirects (`requestPasswordResetCallback` of `better-auth` 1.7), so the token in the log still sets a new password until it expires, one hour by default. Whoever reads the log in that hour can take the account. An address can also hold the id of a patient or an order.

The README said that `path` is the raw path and showed a wrapper for one sink (#11422). A host that did not read it leaked, and Meddit wrote its own rule.

## Decision

`requestLogging()` sets `path` to the route template when the event has one, and removes `path` when it has none: a request that no route answered, and the event of a `log.fork()`. It does so in the `enrich` option that it gives to evlog's middleware, which runs before the console and before each sink. The `enrich` of the app's config runs after it, so an app can still set a `path` of its own.

## Considered Options

- **Redact the secret part.** evlog cannot tell which part of an address is a secret. The package knows the parameters only through the route, and the route already says what the address was for.
- **Only for the auth routes, in `nameAuthOperation()`.** An invite or a download link of the app would still leak.
- **Keep the documented wrapper.** It is safe only in a host that reads the page, and the console line kept the address.

## Consequences

- The log does not say which patient or order an address named. An app logs that id as a field.
- A 404 has no address, only its method and status. An address that matches nothing can be a mistyped link with a token in it.
- `path` and `route` are equal on a request. `path` stays, because evlog's console line and its OTLP summary line are built from it.
- OpenTelemetry asks the same for `url.path`: "Sensitive content provided in `url.path` SHOULD be scrubbed when instrumentations can identify it". The node-app template of `@zukhruf/nx` does it for spans (`getUrlFull`).

## Confirmation

`src/hono/request-logging.test.ts` sends a secret in the address of a route that answers, of one that throws, of none, and beside a query string, and finds it nowhere on the event. `src/better-auth/better-auth.test.ts` does so with better-auth's own reset route, and the fork tests with an id.
