# node-app writes an OpenTelemetry start, and Node loads env and instrumentation before the server

Superseded in part on 2026-12-28 (#11746, Ezz: "Always on") for decision 3, that the SDK starts "when `OTEL_EXPORTER_OTLP_ENDPOINT` is set", and for each sentence below about a start with no endpoint. The variable is required: `env.ts` declares it as `z.url({ protocol: /^https?$/ })`, so a server without it, or with an address that has no scheme, logs `environment.validation.failed` and exits 1, and `instrumentation.ts` and `logging.ts` have no branch for an unset one. Unset meant that no log, span or metric left, and nothing said so. A machine with no collector names an address, and its sends fail. The stack of a test names `http://127.0.0.1:2`, which refuses at once, and only a test that names the profile `telemetry` starts the collector and sends to it (Ezz: "Only tests that ask"). `OTEL_SDK_DISABLED` stays rejected: it would be a second state in which nothing leaves.

Changed in part on 2026-12-28 (#11731) for the first consequence, "a start without the flags checks no setting and traces no library". The second half does not hold for a library that is required late. The image of semantic-layer, started with `--import` of `env.ts` only, still sent the spans of `@opentelemetry/instrumentation-tedious` (one run): its `server.ts` imports `instrumentation.ts` for the stop, and tedious is patched at a later `require`. Only the `env.ts` half fails with no error, and for the image `src/app.test.ts` of each backend reads it ("does not start with a variable that env.ts refuses"). The watch command of the Compose service repeats the flags and no test runs it. That copy stays: `NODE_OPTIONS=--watch` in the service, with no command, was built in semantic-layer and taken back, because it replaces the `NODE_OPTIONS` of a base image in each test stack, Bun reads no `--watch` from it, and Node stops the `node -e` of the health check beside `--watch`.

Changed in part on 2026-12-28 (#11692, [ADR 0045](./0045-a-backend-stops-through-shutdown-on-the-server-of-node-and-terminus-leaves.md)) for decision 6: the exit status follows the cause of the stop, so the image exits 143 after SIGTERM and 1 after a crash, where decision 6 says 0. The stop sends the last spans and logs from the cleanup stack of `src/server.ts`. The reason against `auto-instrumentations-node/register` below was measured with terminus, which has left the template.

Superseded in part on 2026-12-28 (#11674, Ezz: "On, with runtime") for decision 4 and the package list of decision 8. A backend also sends metrics: `instrumentation.ts` gives the SDK no `metricReaders`, so the SDK sends its default metrics every 60 s to the same endpoint, and `new RuntimeNodeInstrumentation()` of `@opentelemetry/instrumentation-runtime-node` 0.40.0, a fifth package, adds event loop delay, heap and garbage collection, which no span gives. `OTEL_METRICS_EXPORTER=none` turns the metrics off. `logRecordProcessors` stays empty, because evlog sends the logs. Request rate, error rate and p95 are still read from the spans: measured on 2026-12-28 on a generated app, the metric histogram gave a p95 of 177 ms where the spans gave 125 ms, and a plain `SUM` over its cumulative rows gave 9.6 times the requests. At 300 requests a minute the metrics added about 4,500 rows and 0.16 MB on disk an hour, 1.7 % on top of the logs and the spans, and the longest stop stayed at about 6.2 s. The migration `send-runtime-metrics` moves the backends that exist.

Superseded in part on 2026-12-27 (#11645, #11497) for the order and the time of the stop (decision 6, and the consequence of 7.6 s) and for the variables that `env.ts` declares (decision 3). The logs go to the same collector as the spans, so one that is down holds both. The stop sends the last spans, and then the logs, so that `telemetry.shutdown.failed` still reaches a collector that takes logs. Each gets at most 3 s, `lastExportMs` of `logging.ts`. At the limit, one JSON line on stderr says what was given up. Measured on 2026-12-27 on the generated server with the real packages, with 0, 1 and 300 requests before the stop, one run each: 3.0, 4.8 and 6.0 s with a port that refuses, and 3.0, 6.0 and 6.0 s with a collector that never answers. With no limit, the second took 34 s to over 90 s. `env.ts` also declares `OTEL_EXPORTER_OTLP_PROTOCOL`, as `http/json` or `http/protobuf`, because evlog sends no log over `grpc`. The SDK still reads each other `OTEL_*` variable itself, and evlog reads some of them ([ADR 0043](./0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md)).

Superseded in part on 2026-12-27 (#11645) by [ADR 0043](./0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md) for `serve` (decisions 2 and 11): it runs the app in the stack. The `command` of the service in `compose.yml` takes the flags from `start-command.ts` too, and the service sets the two variables of the log where the stage does not.

Superseded in part on 2026-12-27 (#11416) by [ADR 0043](./0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md) for the test harness (decision 2): a test runs the image, so its start is the `CMD` of the image, with `OTEL_LOG_LEVEL=warn`, and the harness holds no flags. The file that the Confirmation names `harness.test.ts` is `server-start.test.ts` now.

Status: Accepted 2026-12-26 (backlog #9833).

Decision-makers: Ezz, on the design, on `node --import` for `env.ts` and `instrumentation.ts` in place of side-effect imports, on `startNodeSdk` although it is marked experimental, and on the newest version of each package (2026-12-26); the session of #9833, on the rest.

A generated backend had logs and no traces, so each app that wanted traces wrote its own start of OpenTelemetry. Such a start is easy to get wrong with no error. OpenTelemetry traces a library only when the library loads after the SDK starts, and in a one-file bundle esbuild puts the import of `pg` above that start: the requests were traced and `pg` was not (#11410). `env.ts` has the same need. It must check the environment before any other module reads it, and it did so as the first import of `startup.ts`.

## Decision

1. **Node loads `env.ts` and then `instrumentation.ts` with `--import`, before the server.** The command is `node --import ./src/env.ts --import ./src/instrumentation.ts src/server.ts`. The order matters: `instrumentation.ts` reads variables that `env.ts` checks. `startup.ts` no longer imports `env.ts`.
2. **The flags have one home**, `preloadArguments` of `src/generators/node-app/start-command.ts`. The four starts take them from there: the shebang of `src/server.ts`, from which `@nx/js/node` infers `serve`, the `CMD` of the image of each `--bundler`, and the test harness `src/testing/server.ts`.
3. **`instrumentation.ts` calls `startNodeSdk` of `@opentelemetry/sdk-node` when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.** With no endpoint it starts nothing. `env.ts` declares only that variable, because the SDK reads each other `OTEL_*` variable itself.
4. **Traces only.** `metricReaders` and `logRecordProcessors` are empty, because evlog sends the logs. No library is traced by default: a new app has none to trace.
5. **The server span comes from `@hono/otel`**, between `contextStorage()` and `requestLogging()`. `wideEventRoute()` gives its route, so the span and the log event name the same route, and `traceContext()` puts the ids of the span on the event. `url.full` is the origin, because a URL can hold an id or a token. `/api/healthz` gets no span.
6. **The stop writes the logs, and then sends the last spans.** A collector that is down holds the second step for seconds. A shutdown that fails logs `telemetry.shutdown.failed` and the process still exits 0.
7. **The bundle has three entries and `splitting: true`**, so `server.js`, `env.js` and `instrumentation.js` share one `logging.js` chunk. Without splitting, each entry holds its own copy of the logger and of the SDK handle.
8. **The app declares the four packages**, each the newest on 2026-12-26, three at exact versions and the API as a range (decision 9). `protobufjs`, which the gRPC exporter of the SDK brings, gets `false` in `allowScripts`: its script only prints a warning.

9. **No host pins `@opentelemetry/api` to one version** (Ezz, 2026-12-26). A new app declares `^1.10.0`. The API is one shared copy in which the SDK and each traced library meet. Some libraries pin it exactly: `@ai-sdk/otel` pins 1.9.1. `@opentelemetry/sdk-node` 0.303.0, of the SDK 3.x line, takes `>=1.10.0 <1.11.0`, and the SDK 2.x line asks for less than 1.10.0. An exact pin or an override in the host blocks the 3.x line and gains nothing. The migration `open-opentelemetry-api-range` opens the pin of each repo.
10. **`packageJsonUpdates` move `@opentelemetry/api` to 1.9.0, not to the version of a new app.** This is an exception to decision 9 of [ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md). `@zukhruf/evlog` and `@zukhruf/model-middleware` take `^1.9.0`, so an older API must move. An app on 1.9.x is in the range, and an entry at 1.10.0 would raise it out of what the SDK 2.x takes. Nx never moves a version down.
11. **`OTEL_LOG_LEVEL=warn` stands beside `NODE_NO_WARNINGS=1`** in `serve` and in both images, from one constant (`jsonOnlyEnv`), so each line of the log is JSON. It is a variable and not the option `logLevel`, so `OTEL_LOG_LEVEL=debug` still works.

## The migration

`start-backends-with-opentelemetry` brings the start to the servers that `node-app` wrote before. A backend moves as a whole or not at all: with half of the start, the server runs and checks no setting or traces no library, and no error says so. Each new text comes from the generator. A backend with a `src/instrumentation.ts` of its own gets one next step. A backend with a file that lost the lines of `node-app` gets a next step for each such file, and one that names the start command. An image and a `serve` with no `NODE_NO_WARNINGS=1` get only `OTEL_LOG_LEVEL=warn`, because their `logging.ts` does not log the warnings of Node.

No known app has the text of the generator, so each gets next steps. Measured on 2026-12-26 against the templates of 35edad0eb, in percent of the lines (#9833):

| App            | `app.ts` | `env.ts` | `logging.ts` | `server.ts` | `startup.ts` | Own `instrumentation.ts` |
| -------------- | -------- | -------- | ------------ | ----------- | ------------ | ------------------------ |
| Meddit         | 77       | 81       | 51           | 70          | 25           | yes                      |
| semantic-layer | 59       | 62       | 61           | 4           | 0            | yes                      |
| factory        | 14       | 55       | 34           | 64          | 25           | no                       |
| whatisgoingon  | 65       | 50       | 24           | 62          | 100          | no                       |

## Considered Options

- **A package of zukhruf that starts the SDK.** Not selected. `startNodeSdk` does the work, and the rest is the settings of the app. .NET Aspire writes the same into the app (`aspire-servicedefaults`).
- **Side-effect imports at the top of `server.ts`, or `await import`.** REJECTED by Ezz: `--import` is the way that Node and OpenTelemetry document, and no import exists only for its side effect.
- **`--import @opentelemetry/auto-instrumentations-node/register` in place of the file.** REJECTED. It sends its last batch on SIGTERM while terminus ends the process: 0 of 3 spans arrived when the stop came at once, and 3 of 3 after a wait of 6.5 s. It also starts slower (236 ms against 180 ms, median of 8).
- **A configuration file (`OTEL_CONFIG_FILE`).** REJECTED. `startNodeSdk` then takes no resource from code.
- **`OTEL_SDK_DISABLED` in place of the check of the endpoint.** REJECTED. With nothing set the SDK sends to `localhost:4318`, so an app with no collector would need a setting. The variable still works.
- **The headers in `env.ts`, as a pair with the endpoint.** REJECTED. A collector on the same network takes no header.

## Consequences

- A start without the flags checks no setting and traces no library, and no error says so. A test reads each of the four starts.
- A start with no endpoint still loads the SDK: 194 ms against 153 ms (median of 12, on a loaded machine).
- With a collector that is down, the stop takes 7.6 s of the 10 s that Docker gives.
- When the collector refuses a batch, the SDK prints one JSON line to stderr. At its default level, `info`, it also prints one line that is not JSON to stdout; `OTEL_LOG_LEVEL=warn` stops that line (decision 11). Another start, such as the test harness, does not set it and still prints the line.
- An app that exists changes only through the migration above ([ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md)).
- The `prisma` generator does not add the instrumentation of `pg`.

- With the API at 1.9.1 and `@opentelemetry/sdk-node` 0.303.0 beside it, npm stops with ERESOLVE. With `^1.9.1` it installs (probed on 2026-12-26).

## Confirmation

- The tests of the two migrations are in `src/migrations/update-0-8-817`. An untouched backend of each `--bundler`, alone and with `pair`, `prisma` and `auth`, ends as a fresh one, and `baselines.test.ts` shows the same for the workspaces of old releases.
- `src/generators/node-app/start-command.test.ts` reads the four starts. `generated-sources.test.ts` reads the `serve` that Nx infers: `node --watch --import ./src/env.ts --import ./src/instrumentation.ts src/server.ts` in the project root.
- `src/generators/node-app/source/harness.test.ts` runs the generated app with stand-ins for the packages that zukhruf does not install. With no endpoint the SDK does not start. With no `HOST` the start logs one `environment.validation.failed` event and exits 1, before the SDK loads.
- `src/e2e/image.ts` runs each image with the real packages against an OTLP receiver: the one span and its name, no span for the health route, the ids in the log event, `url.full`, and exit 0 when the receiver answers 401.
- On 2026-12-26 a workspace with a backend of each `--bundler` was generated and installed (`@opentelemetry/sdk-node` 0.303.0, `@opentelemetry/api` 1.10.0, `@hono/otel` 1.4.1, hono 5.0.3, evlog 2.40.1, Node 26.15). Its `lint`, `typecheck`, `build` and `test` passed. The `CMD` of each Dockerfile, run outside Docker, gave the same results as the list above, and so did the source on Bun 1.5.0. With no endpoint, a receiver on `127.0.0.1:4318` got no request.
- In that bundle, one chunk calls `initLogger`, and `server.js`, `env.js` and `instrumentation.js` import it.
- In the probe of the design, with hono 5.0.3 and evlog 2.41.0, 6 of 6 requests gave a span and 6 of 6 log events held its ids, from the source and from the split bundle, and `pg` was traced in both.
