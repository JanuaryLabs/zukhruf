# The package sets up evlog for Node servers with Hono, on evlog's own extension points

Status: Accepted 2026-12-17 (backlog #6717).

Decision-makers: Ezz on the extraction ("get it right in a comprehensive and intact manner first, then we extract", 2026-11-30), the package instead of a template only ("maybe this needs to be turned into own package if we feel having a template is not enough", 2026-11-30), the name `@zukhruf/evlog`, the latest evlog and its extension points, the scope by domain ("the strike 3 doesn't hold here"), the consumers, and Hono's context storage ("always assume that we use context storage from Hono"), all on 2026-12-17; the zukhruf session of 2026-12-17 on the rest, from the host survey and evlog's source.

Nine Node servers set up evlog with their own copy of the same rules: Meddit, the `@zukhruf/nx` node-app template, factory, whatisgoingon, text2sql's `@stdlib/logging`, blackboard, education, cold-ambulance and virtual-care. The copies drifted into bugs: factory and whatisgoingon log a thrown 4xx at `error` (#6702, #6703), blackboard logs a returned 4xx at `warn` (#6704), and virtual-care breaks on an evlog bump (#6713). The template copies its code into each app once, and each copy then drifts; nx ADR 0016 records that each fix is copied by hand. On 2026-12-17 a survey read 22 Hono servers in 20 repos (reports `evlog-hosts-a.md`, `evlog-hosts-b.md` and `hono-hosts-without-evlog.md` in `~/.claude/scratch/6717` on the devbox; their findings are in backlog #6717). Every server uses Hono as its only HTTP framework.

## Decision

`@zukhruf/evlog` holds every part of the domain "evlog on a Node server with Hono", with OpenTelemetry and better-auth as optional peers. A part goes in when it belongs to that domain, whatever its number of copies. An app keeps only its own facts: its service name, its excluded routes, its own redaction paths, its field list for a remote sink, its error response shape and its alert channel.

The package is built only on evlog 2.40.1's own extension points: a config that an app `extends` (`defineEvlog`), plugins (`definePlugin`, `enricherPlugin`, `drainPlugin`, with the hooks `setup`, `enrich`, `drain`, `keep`, `onRequestStart`, `onRequestFinish`, `onClientLog`, `extendLogger`), evlog's adapters, and evlog's toolkit (`createMiddlewareLogger`, `createLoggerStorage`). Where evlog has no extension point, ADR 0006 applies.

The shape follows `@zukhruf/authentication`: the root export imports only evlog (`@zukhruf/async` stays a dependency because the `./hono` declarations name its `Clock`); each framework is a subpath (`./hono`, `./opentelemetry`, `./better-auth`, `./google-cloud`) whose dependency is an optional peer. A daemon with no Hono imports only the root. The Hono parts read the request with Hono's `getContext()` and `tryGetContext()`: every app registers `contextStorage()`.

The preset of `@zukhruf/nx` keeps the app-owned wiring (the service name, the env reading, the middleware registration, the `onError` shape, the shutdown) and imports the package for the logic. An nx migration (nx ADR 0017) moves the apps that the generator made before.

## Considered Options

- **The `@zukhruf/nx` template only.** A template copies the code once; a fix then needs a hand edit in each app. Five of the nine copies never came from the template, so it cannot reach them.
- **Scope by the Rule of Three.** A part with fewer than three copies would stay in the apps. Ezz rejected it on 2026-12-17: the count says when a package is made, not what goes into it.
- **An npm package.** `npm search evlog` on 2026-12-17 found no generic preset for Hono servers (README, "Why no npm package does this").
- **`@zukhruf/logging`.** Ezz chose `@zukhruf/evlog`: the package configures one library, as `@zukhruf/eslint` configures ESLint.

## Consequences

- A server that has its own logging setup can keep it (Ezz, 2026-12-17). The good parts of the setups that stay are in this design: Sentry issues without 4xx through evlog's sentry adapter, and a flush before `process.exit()`.
- The Hono servers with no structured logging (serverize, ipay, iworked, bid, pm, thing, impact-hub) are out of scope for now.
- Each consumer has a migration item that waits for this package (#6701, #6702, #6703, #6704, #6707, #6713, #6714, #6715, meddit #9017, semantic-layer #9018, agent-plugin #9019).

## Confirmation

- The host survey of 2026-12-17: each logging part of each server, with file and line, mapped to the package, the preset, the app or deletion.
- evlog 2.40.1 `dist/audit-*.d.mts:51-70` (the plugin contract), `dist/define-*.d.mts:46-114` (`extends`), `dist/toolkit.d.mts:14` (the toolkit exports).
- `packages/authentication/package.json`: subpaths with optional peers.
