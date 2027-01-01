# @zukhruf/evlog

Set up [evlog](https://github.com/hugorcd/evlog) the same way in every Node server that uses Hono. evlog writes one **wide event** for each request: one structured record with every field that the request collected. This package gives the parts that each server wrote again for itself: the log level from the HTTP status, the redaction rules, the sinks that send events to a log store, the route template on each event, and one wide event for work outside a request. An app keeps only its own facts: its service name, its excluded routes, its own redaction paths and the field list that it sends to a remote store.

For the logs, the package uses only evlog's own extension points: an evlog config that an app `extends` (`defineEvlog`), plugins (`definePlugin`, `enricherPlugin`, `drainPlugin`), evlog's adapters, and evlog's toolkit for a unit of work. `removeErrorText()` and `logSpanAttributes()` are processors for spans, and `sendLogRecordsToEvlog()` is one for log records, that the app gives to its own OpenTelemetry SDK. Where evlog has no extension point for a need, the package works around it until evlog fixes it upstream. [Workarounds until evlog fixes them](#workarounds-until-evlog-fixes-them) lists each one.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/evlog evlog hono
```

```ts title="src/logging.ts"
import { defineEvlog, initLogger, log, toLoggerConfig } from 'evlog';

import { LogsDroppedWarning, RemoteSink, serverPreset } from '@zukhruf/evlog';
import { createOTLPDrain } from '@zukhruf/evlog/otlp';

const otlp = new RemoteSink(
  'otlp',
  createOTLPDrain({
    serviceName: 'api',
    recordShape: 'compact',
    semanticConventions: true,
  }),
);

export const config = defineEvlog({
  extends: serverPreset(),
  service: 'api',
  env: {
    environment: process.env.DEPLOYMENT_ENVIRONMENT,
    commitHash: process.env.BUILD_SHA,
    version: process.env.BUILD_SHA,
  },
  plugins: [otlp.plugin()],
  exclude: ['/api/healthz', '/assets/**'],
});

initLogger(toLoggerConfig(config));
process.on('warning', (warning) => {
  // Not through log: the sink would drop that event too, and warn without end.
  if (warning instanceof LogsDroppedWarning) {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'warn',
        service: 'api',
        event: 'process.warning',
        message: warning.message,
      }),
    );
    return;
  }
  log.warn({ event: 'process.warning', error: warning });
});
export { otlp };
export { log } from 'evlog';
```

```ts title="src/app.ts"
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';

import { requestLogging } from '@zukhruf/evlog/hono';

import { config } from './logging.ts';

const app = new Hono();
app.use(contextStorage(), requestLogging(config));
```

The `@zukhruf/nx` node-app generator writes a fuller form of both files, with OpenTelemetry in them: `traceContext()` is the first of `plugins` ([Link logs to traces](#link-logs-to-traces)), and the middleware of `@hono/otel` stands between `contextStorage()` and `requestLogging(config)`. The app owns them after that.

## Set up logging in a Hono server

`requestLogging(config)` is one middleware. Inside it, the order is fixed: evlog's Hono middleware, then Hono's `requestId()`, then the route template, then the status of a request that the client left. An app cannot put these parts in the wrong order ([ADR 0004](./docs/adr/0004-request-logging-is-one-middleware-that-reads-the-request-through-hono-context-storage.md)).

| Part               | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| evlog's middleware | Starts the wide event. It reads an incoming `x-request-id`, or makes one. It logs the error that the app's `onError` handled (`evlog/hono` `index.mjs:55`), so `onError` never logs it again.                                                                                                                                                                                                                                                                                                             |
| request id         | Hono's `requestId()` with a generator that returns evlog's id. The `X-Request-Id` that a client reads finds the wide event. An incoming `x-request-id` that Hono's check refuses (more than 255 characters, or a character outside `[\w\-=]`) is replaced by a new id on the response and on the wide event: evlog takes the header unchecked.                                                                                                                                                            |
| route template     | After the handler, sets `route` to the route that answered (`routePath()`), the OpenTelemetry `http.route`. A route that a handler set earlier wins, such as an auth operation behind a catch-all route. A request that no route answered (Hono's `notFound`) gets no `route`, unless the app registers a pass-through `app.use()` middleware after `requestLogging()`: then it gets that middleware's pattern, because Hono 5 records an `app.use()` middleware and an `app.all()` handler the same way. |
| path               | Shows the route template in place of the address on the event, before the console and each sink get it: an address can hold a token or an id, as `/reset-password/<token>` does. A request that no route answered and the event of a `log.fork()` have no `path`. An app that needs an id logs it as a field of its own ([ADR 0015](./docs/adr/0015-the-route-template-stands-for-the-address-of-a-request.md)).                                                                                          |
| client left        | When the client leaves before the answer starts, the response is 499 (client closed request). A client that leaves in the middle of a streamed answer keeps the status that the answer started with, such as 200. The level rule logs it at `warn` when it has an error at `error`, thrown or logged by the handler; with no error, the event keeps the level of its log calls, as any 4xx does ([ADR 0002](./docs/adr/0002-the-level-of-a-request-follows-its-http-status.md)).                          |

The app registers `contextStorage()` of `hono/context-storage` before `requestLogging()`. Each Hono part of this package reads the request with `getContext()` or `tryGetContext()`, and takes no `Context` parameter.

`requestLogging()` types the variables it sets, as Hono's own middlewares do: `c.var.log` is evlog's logger and `c.var.requestId` is a string, so an app writes no `declare module 'hono'` block for them.

`wideEventRoute()` gives the route of the current wide event. An OpenTelemetry HTTP middleware uses it to name the server span, so the span and the logs group by the same route:

```ts
httpInstrumentationMiddleware({ getRoute: () => wideEventRoute() });
```

## Choose the log level from the status

`serverPreset()` holds the plugin `level-from-status` ([ADR 0002](./docs/adr/0002-the-level-of-a-request-follows-its-http-status.md)):

| Response                | Level                                       | Error on the event                  |
| ----------------------- | ------------------------------------------- | ----------------------------------- |
| 5xx, returned or thrown | `error`, or `fatal` after a `log.fatal()`   | kept, with its stack                |
| 4xx, with an error      | `warn`, thrown or returned                  | kept, with its own fields; no stack |
| 4xx, with no error      | the level of the log calls (`info` if none) | none                                |
| 1xx to 3xx              | the level of the log calls                  | unchanged                           |

A thrown 4xx and a returned 4xx after a logged error look the same to the rule: evlog's Hono middleware logs the error that `onError` handled with the same `log.error()` call. The rule runs only inside evlog's request pipeline. A wide event of `withWideEvent()` (method `INTERNAL`) is outside it: a unit of work answers no client, so a throw stays at `error`, with its stack, whatever status its error has ([ADR 0005](./docs/adr/0005-a-unit-of-work-outside-a-request-is-one-wide-event-on-evlogs-toolkit.md)). evlog runs no plugin on an event of a bare `log.info()`.

## Enrich each request

`serverPreset()` registers evlog's default enrichers as the plugin `default-enrichers` (`createDefaultEnrichers()` of `evlog/enrichers`): the user agent, the request and response sizes, the trace context of an incoming `traceparent` header, and the geo data of platform headers. They are on in every app (Ezz, 2026-12-17; [ADR 0007](./docs/adr/0007-evlogs-default-enrichers-are-on-in-every-app.md)). They are a plugin, not the `enrich` option, because `toLoggerConfig()` keeps `plugins` and drops `enrich`. evlog redacts an event before it enriches it, so the preset redacts what these enrichers add: a secret in the raw `User-Agent` header or in `tracestate` is masked. The browser, system and device that evlog reads from the user agent stay as they are.

## Redact secrets

`serverPreset()` turns on redaction with:

- evlog's built-in maskers: `bearer`, `iban`, `creditCard`, `email`, `ipv4`, `phone`, `jwt`, `secrets`, and the ones that evlog leaves off: `urlPassword`, `privateKey`, `apiKeys`.
- The paths of every server: `authorization`, `cookie`, `set-cookie`, `apiKey`, `connectionString`, `databaseUrl`, `pwd`, `api_key`, `api-key`, `x-api-key`, `*_api_key`, `*_API_KEY`, `*-api-key`, `*ApiKey`, `privateKey`, `private_key`, `accessKey`, `*AccessKey`, `*_ACCESS_KEY`, `secretKey`, `accountKey`, `credentials`, `passphrase`, `sessionId`, `session_id`, `otp`, `dsn`, `database_url`, `connection_string`, `proxy-authorization`. A name without `*` matches in any letter case, a name with `*` only as written.
- Patterns for secrets in free text: an environment assignment (`TOKEN=…`, also with a quoted value), a `key: value` secret, a `--password` flag, a header line, a token or a signature in a query string (`sig=` of an Azure SAS address). The key of a `key: value` secret can be quoted JSON (`{"password":"…"}`) and can end a longer name (`db_password`, `accessToken`, `AccountKey` of an Azure connection string), so a text such as `next_page_token: abc` is masked too.

The preset also writes each `bigint` of an event as its decimal string, in `redact.transform`: evlog writes events with `JSON.stringify`, which throws on a `bigint`, and the request would answer 500. An app that sets its own `redact.transform` replaces that one.

No rule on names sees a secret in a pair such as `{ name: 'password', value: '…' }` or in a list of header tuples: log an object with the name as its key.

An app adds its own paths in its config. evlog concatenates `redact.paths` and `redact.patterns` of the config with those of the preset (`defineEvlog` `extends`).

## Send events to a log store

Each sink is one evlog drain plugin: a `RemoteSink` over one of evlog's own adapters. The package writes no adapter of its own, except where evlog has none or its own cannot do the job ([ADR 0009](./docs/adr/0009-each-sink-is-its-own-drain-plugin-and-the-fields-of-every-event-are-their-own-plugin.md)).

```ts
import { createBetterStackDrain } from 'evlog/better-stack';
import { sendBatchToSentry } from 'evlog/sentry';
import { defineDrain, isErrorWideEvent } from 'evlog/toolkit';

import { AllowedFields, RemoteSink, eventFields } from '@zukhruf/evlog';
import { createOTLPDrain } from '@zukhruf/evlog/otlp';

const otlp = new RemoteSink(
  'otlp',
  createOTLPDrain({
    serviceName: 'api',
    recordShape: 'compact',
    semanticConventions: false,
  }),
  {
    allowedFields: new AllowedFields([
      'route',
      'status',
      'error.name',
      'error.code',
    ]),
  },
);
const betterStack = new RemoteSink('better-stack', createBetterStackDrain());
const sentry = new RemoteSink(
  'sentry-issues',
  defineDrain({
    name: 'sentry-issues',
    resolve: () => ({
      dsn: process.env.SENTRY_DSN,
      issues: true,
      metrics: false,
      retries: 0,
    }),
    send: (events, config) =>
      sendBatchToSentry(events.filter(isErrorWideEvent), config),
  }),
);

const plugins = [
  eventFields({ component: 'api' }),
  otlp.plugin(),
  betterStack.plugin(),
  sentry.plugin(),
];
```

The logs go to Better Stack through `evlog/better-stack`, and the issues to a Sentry-protocol error tracker, such as Better Stack error tracking, through evlog's `sendBatchToSentry`. It sends each event that it gets as a log, and each `error` or `fatal` event also as an issue, unless `error.status`, `error.statusCode` or the event's `status` is a 4xx, so the drain gives it only the errors (`isErrorWideEvent`, evlog 2.41.0) ([ADR 0012](./docs/adr/0012-errors-reach-a-sentry-protocol-tracker-through-evlogs-own-sender-given-the-errors-only.md)). An issue that the tracker refuses is a line of evlog on stderr, not a `LogsDroppedWarning`. `retries: 0` leaves the retries to the sink's pipeline. The release of an issue is the event's `version`, so the config sets `env.version`, as `@zukhruf/nx:node-app` does with `BUILD_SHA`.

`eventFields(fields)` is the enricher plugin `event-fields`. It sets the fields on each request event and each `withWideEvent()` event. A bare `log.info()` event does not get them until evlog fixes that upstream (backlog #9041). No sink adds them, because a sink does not know the content of an event.

Each sink:

1. Wraps its adapter in evlog's `createDrainPipeline`, and gives it as `drainPlugin(<name>)` from `plugin()`. It keeps evlog's batching.
2. Gives its adapter the event projected to its `allowedFields`, when it has them: an error and any other object leave only through their listed keys whose values are scalars or arrays of scalars, and `timestamp`, `level`, `service` and `environment` always leave.
3. Reports the events that its pipeline drops as a `LogsDroppedWarning` through `process.emitWarning`. Its `count` is the number of dropped events, also when the store refuses a part of a batch. A full buffer loses one event for each new one: the first is reported at once, and the others together, with the next batch that fails or when the buffer is empty again. A listener that logs warnings writes this one elsewhere, as [Use it](#use-it) does.
4. Flushes on `flush()` and on `[Symbol.asyncDispose]()`.

The name of a sink is the name of its plugin, and evlog keeps the last plugin of a name, so two sinks of one app need two names.

A key of an `AllowedFields` list is a path (`error.name`) and also the own name of a field with a dot in it, as in `log.set({ 'http.route': '/' })`.

Four more things are easy to miss with an `AllowedFields` list:

- **`path` is the route template, not the address** ([Set up logging in a Hono server](#set-up-logging-in-a-hono-server)). The compact record of evlog's OTLP adapter builds its summary line, `GET /patients/:id (200)`, from it, so list `path` to keep that line.

- **`message` and `event` are the text of an event outside a request.** `createOTLPDrain()` reads the text from them, so a list with neither leaves the name of the service as the text.

- **A function around an adapter must call its `raw()`.** `defineDrain` over the adapter's `raw()` keeps the report of dropped events. A plain function around the adapter loses it: the adapter swallows its own failure, and `raw()` is the call that rejects.

- **`traceId`, `spanId`, `version` and `commitHash` leave only when the list has them.** evlog's OTLP adapter reads them from the event to link the log to its trace and to name the release.

In a server, the sinks live as long as the process. Call their flushes from the cleanup stack of the program, as the `src/server.ts` of `@zukhruf/nx:node-app` does (`cleanup.defer(flushLogs)`), and before `process.exit()` after a fatal boot error:

```ts
await Promise.all([otlp.flush(), betterStack.flush(), sentry.flush()]);
```

Do not declare a sink with `await using` at the top level of a module: it is disposed when the module finishes its evaluation.

## Log work outside a request

`withWideEvent(name, work)` writes one wide event for one unit of work: a boot phase, a job, a shutdown ([ADR 0005](./docs/adr/0005-a-unit-of-work-outside-a-request-is-one-wide-event-on-evlogs-toolkit.md)).

```ts
await withWideEvent('database.migrate', async (log) => {
  log.set({ migrations: pending.length });
  await migrate();
});
```

The event names the work as evlog's own `eve` integration names a turn: `method` is `INTERNAL` (OpenTelemetry's span kind for work with no remote caller) and `path` is the name, so an OTLP sink exports them as `http.request.method` and `url.path`. It has evlog's duration, and a throw sets the error and the level `error`, whatever status the error has, and is thrown again. The event has a `status` only when the work set one: the work answers no client. A 4xx on the thrown error is the answer of an upstream that the work called, so the event has it as `error.response.status`, where axios, ky and Octokit have it; in `error.status`, evlog's Sentry sender would take the failed work for a client's mistake and open no issue. A thrown value that is no `Error` keeps its message and code. Inside the work, `useLogger()` of `evlog/hono` gives the same logger: the work runs in evlog's Hono storage. Every plugin runs on the event, as on a request.

## Take logs from the browser

`clientLogs({ config, budget, clock })` is a Hono route that takes events from the app's own pages ([ADR 0004](./docs/adr/0004-request-logging-is-one-middleware-that-reads-the-request-through-hono-context-storage.md)). It takes the app's config, as `requestLogging(config)` does, and runs each event through that config's plugins, redaction and drain:

```ts
app.route(
  '/api/client-logs',
  clientLogs({ config, budget: { events: 500, windowMs: 60_000 }, clock }),
);
```

The body is evlog/http's batch: a JSON array of `{ event }`, which `createHttpLogDrain()` of `evlog/http` sends. Each `event` is evlog's `IngestPayload`: a `timestamp`, a `level` and the event's fields. The route follows the contract of evlog's own ingest route for Nuxt (`runtime/server/routes/_evlog/ingest.post.mjs`), with four rules of its own: it refuses a request whose `sec-fetch-site` is not `same-origin` (403), where evlog compares `Origin` or `Referer` with the host; its size limit; its budget; and the keys that it drops, `audit` and each key that starts with `_`, so a page cannot forge an audit record or force an event past the sampling. An event that matches a `sampling.keep` rule of the app is kept, as the app asked. The client's `durationMs` and `duration` stay on its event. It checks each event and its level (400), emits each event with `source: 'client'`, and calls the `onClientLog` hook of each plugin. The `timestamp` must be an ISO 8601 string, such as `2026-12-17T09:30:00.000Z` (400 otherwise): evlog's route also takes a number, which it checks against the wall clock. A body over 256 KiB is refused with 413. The route adds a budget of events for each time window (429 past it), because a broken page can send without end. The clock is an input (root [ADR 0004](../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md)).

## Link logs to traces

`traceContext()` of `@zukhruf/evlog/opentelemetry` sets `traceId` and `spanId` of each wide event from the active OpenTelemetry span. It reads the span of a request when `requestLogging()` starts, because evlog emits the event of a streamed answer (`text/event-stream`) only when its body ends, after the span. So mount the middleware that starts the server span before `requestLogging()`. An event that has no `spanId` yet, such as one of `log.fork()`, takes the ids of the span that is active at its emit. evlog's own trace enricher reads only an incoming `traceparent` header, so a request's server span and a job's span do not reach the event without this plugin. Register it after `serverPreset()`'s plugins, so it overwrites the ids that the header gave.

## Send OpenTelemetry log records to evlog

An installed instrumentation can emit OpenTelemetry log records. With `logRecordProcessors: []` they are lost. `sendLogRecordsToEvlog()` of `@zukhruf/evlog/opentelemetry` writes each one as an evlog event, so it gets the app's redaction and reaches its sinks ([ADR 0016](./docs/adr/0016-the-log-records-of-opentelemetry-go-through-evlog.md)):

```ts
logRecordProcessors: [sendLogRecordsToEvlog()],
```

The event has the level of the record's severity, its attributes as fields, its exception as `error`, and the ids of the span that it was emitted in. `event` is the record's event name, or the name of its instrumentation scope.

## Put span attributes on the log event

OpenTelemetry's context carries a fact, such as the conversation of an MCP call, to each span of a request, but not to the log event of the request. `logSpanAttributes()` of `@zukhruf/evlog/opentelemetry` is a span processor that copies the attributes you name from each span to that event, as the span starts ([ADR 0017](./docs/adr/0017-a-span-processor-copies-named-span-attributes-to-the-log-event-of-the-request.md)):

```ts
spanProcessors: [
  // first the processor that sets the attributes
  logSpanAttributes(['user.id', 'gen_ai.conversation.id']),
],
```

It reads the attributes that the span has at its start, so it stands after a processor that sets them. A span outside a request of `requestLogging()` changes no event.

## Remove error text from spans

An instrumentation can record the text of an error on its span: `@hono/otel` records the message and the stack of the error of a 5xx, and `@opentelemetry/instrumentation-tedious` puts the message of SQL Server on the span status. Such a message can quote a value of the data. `removeErrorText()` of `@zukhruf/evlog/opentelemetry` is a span processor that removes the status message, `exception.message` and `exception.stacktrace` from each span before it is exported. The status code, `exception.type` and all other attributes stay ([ADR 0014](./docs/adr/0014-the-error-text-of-a-span-is-removed-by-a-span-processor-of-this-package.md)).

```ts title="src/instrumentation.ts"
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { startNodeSdk } from '@opentelemetry/sdk-node';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';

import { removeErrorText } from '@zukhruf/evlog/opentelemetry';

startNodeSdk({
  spanProcessors: [
    removeErrorText(),
    new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
  ],
});
```

A `spanProcessors` list given to `startNodeSdk` or `NodeSDK` replaces the processors that the SDK builds from the environment (`@opentelemetry/sdk-node` 0.303.0, `dist/create-from-env.mjs:196-198` and `dist/sdk.mjs:104-107`). So put the processor that exports the spans in the same list. Without it, no span is exported.

## Name auth operations

better-auth answers every auth call under one catch-all route (`/api/auth/*`). Call `nameAuthOperation(ctx)` of `@zukhruf/evlog/better-auth` in the app's `hooks.before`. It sets `route` to the endpoint's template, such as `/api/auth/reset-password/:token`. `requestLogging()` shows the route in place of the address, so no token reaches the log. Without the call, the event shows `/api/auth/*`, also with no token. A better-auth plugin cannot do it: the app's own `hooks.before` runs before the hooks of a plugin (better-auth `dispatch.mjs:162-188`).

`betterAuthLogger()` gives better-auth's `logger` option, so better-auth's own messages become evlog events. Inside a request they join its wide event: an `Error` that better-auth passes is the event's `error` at every level, and the message that came with an error is `betterAuth.message`.

## Log from a CLI or a daemon

The root export imports neither Hono nor a Hono part. A process with no Hono server, such as a CLI or a daemon, needs only the root export: `serverPreset()`, `eventFields()`, `RemoteSink` and `withWideEvent()`. To send over OTLP, it takes `createOTLPDrain()` of `@zukhruf/evlog/otlp`, which imports no Hono part either.

In a scope that ends, such as a CLI run, a job or a test, declare each sink with `await using`, which flushes it when the scope ends:

```ts
await using otlp = new RemoteSink(
  'otlp',
  createOTLPDrain({ serviceName: 'import' }),
);
```

## Log from a library

A library that logs declares `evlog` as a peer dependency of the host's major version. It calls `log`, `createLogger` or `useLogger`, and never `initLogger`. evlog keeps one config for the whole process (`globalThis[Symbol.for('evlog.registry.v2')]`), and the last `initLogger` clears the drains of every copy. A library needs nothing from this package.

## Workarounds until evlog fixes them

The package uses evlog as it is designed. It works around a gap only where evlog has no way to do the thing, and says so here (Ezz, 2026-12-17 and 2026-12-29; [ADR 0006](./docs/adr/0006-three-gaps-of-evlog-are-worked-around-here-until-evlog-fixes-them.md)). When evlog ships a fix, the package removes its workaround and keeps its own API. The move to evlog 3 is backlog #9041.

| Gap in evlog 2.41.0                                                                                                                                                                                                                                                                                                   | Evidence                                        | Workaround here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An event of a bare `log.info()` runs no plugin, and `env` holds only 5 fixed fields. A field such as `component` cannot reach every event.                                                                                                                                                                            | `emitWideEvent()`, `EnvironmentContext`         | `eventFields(fields)` sets the fields in an enricher, on request events and `withWideEvent()` events. A bare `log.*` event gets no workaround: it waits for the fix in evlog (backlog #9041; [ADR 0009](./docs/adr/0009-each-sink-is-its-own-drain-plugin-and-the-fields-of-every-event-are-their-own-plugin.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| The error serializer keeps a fixed list of keys, so the own fields of an error (`errno` and `syscall` of Node, `number` and `state` of SQL Server, an app's own) and the members of an `AggregateError` are lost. A bare `log.*` event runs no `extendLogger`, and `redact.transform` sees only the serialized error. | `serializeError()`, `createLogMethod()`         | `serverPreset()` holds the `extendLogger` plugin `error-fields`, which copies each own field of the error whose value is a scalar or an array of scalars, the members of an `AggregateError`, and the same fields of up to 5 causes, before evlog serializes the error. It does so for an error of `log.error()` and for an `error` in the fields of `log.set()` and of each level method. evlog 2.41.0 also merges a later error into the earlier one, so the plugin makes the last error of an event replace the one before it, as evlog 3 does by itself. Redaction runs over them. A bare `log.error()` still loses them: it waits for the fix in evlog (backlog #9041; [ADR 0010](./docs/adr/0010-an-error-keeps-its-own-scalar-fields-and-those-of-its-causes.md)). |
| An event is written with `JSON.stringify`, which throws on a `bigint`: the request answers 500 and its event is lost.                                                                                                                                                                                                 | `emitWideEvent()`, `outputWideEvent()`          | `serverPreset()` writes each `bigint` as its decimal string in `redact.transform`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| An event is redacted before it is enriched, so what an enricher copies from a header is not.                                                                                                                                                                                                                          | `runEnrichAndDrain()`                           | `serverPreset()` redacts what the default enrichers add. An app's own enricher gets no workaround: it adds no secret.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| With `pretty: true`, a tagged log (`log.info('auth', 'text')`) goes to the console as it is, with no redaction, and reaches no sink.                                                                                                                                                                                  | `emitTaggedLog()`                               | None. Log an object: `log.info({ message: 'text' })`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A `log.fork()` event reaches the plugins only when the middleware options have an `enrich` or a `drain`, or `initLogger()` got a drain.                                                                                                                                                                               | `forkBackgroundLogger()`                        | `requestLogging()` always gives the options an `enrich`, the one that shows the route as the path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| evlog runs no `extendLogger` on a fork, so an error that a fork throws keeps its name, message, stack and code, and loses its own fields.                                                                                                                                                                             | `forkBackgroundLogger()`                        | None.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| evlog has no adapter for Google Cloud Logging.                                                                                                                                                                                                                                                                        | `dist/adapters/` lists no such adapter          | `createCloudLoggingDrain({ projectId, stream? })` of `@zukhruf/evlog/google-cloud` writes Cloud Logging's structured JSON lines (`severity`, `time` from evlog's `timestamp`, `logging.googleapis.com/trace`, `logging.googleapis.com/spanId`) to `stream`, `process.stdout` by default. `projectId` is required: Cloud Logging links a line to its trace only through the trace's resource name, `projects/<projectId>/traces/<trace id>`. Set evlog's `silent: true` with it, as evlog documents for platforms that read stdout, so evlog's own console line does not write each event twice.                                                                                                                                                                           |
| Over OTLP, the text of a record that is no request is the name of the service, so a list of logs reads `api` on each line, an error too. No option gives another text.                                                                                                                                                | `toOTLPLogRecord()` in `dist/adapters/otlp.mjs` | `createOTLPDrain()` of `@zukhruf/evlog/otlp` gives the message of the event, else its `event`, else the service. The text must be one of these two fields: an allow-list of a `RemoteSink` that leaves them out leaves the name of the service.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## Errors

| Error                | When                                                                                                                                                                                                                                                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LogsDroppedWarning` | A sink's pipeline dropped events: the store refused them, or the buffer was full. `count` is their number. Its `code` is `ZUKHRUF_EVLOG_LOGS_DROPPED`; the pipeline's error is its `cause`. It is emitted with `process.emitWarning`, not thrown. Listen to the process `'warning'` event to route it elsewhere. |

## What the package does not do

- **It has no adapter for a service that evlog covers.** Better Stack, Sentry, Axiom, Datadog, Loki and the others are evlog's adapters, and `RemoteSink` takes them. `createOTLPDrain()` is evlog's OTLP adapter too, [with one gap worked around](#workarounds-until-evlog-fixes-them).
- **It does not set up OpenTelemetry tracing.** The NodeSDK and its instrumentations are traces, not logs; each app starts them, and gives `removeErrorText()`, `logSpanAttributes()` and `sendLogRecordsToEvlog()` to its own SDK.
- **It has no browser logger.** The browser side is `evlog/http`.
- **It does not choose an app's fields that leave the machine.** Each app lists them in its own `AllowedFields`. The package adds only `timestamp`, `level`, `service` and `environment`, and lets an object leave only through its listed scalar keys.
- **It does not route alerts.** An alert channel, such as ntfy, is a `RemoteSink` over the app's own adapter.
- **It does not support a framework other than Hono.** Every server in scope uses Hono (#6717).

## Who uses it

| Consumer               | How                                                                                                                                            | Record        |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `@zukhruf/nx` node-app | The generated `logging.ts` and `app.ts` import the package instead of writing ~130 lines, and `instrumentation.ts` imports `removeErrorText()` | #6701, #11901 |

This app has an open item to move to the package, and does not import it yet:

| App                      | What it will use                              | Item               |
| ------------------------ | --------------------------------------------- | ------------------ |
| agent-plugin claude-pool | `serverPreset()`, with evlog's own file drain | agent-plugin #9019 |

## The same concepts in other systems

| Concept                              | Other systems                                                                                                                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Level from the HTTP status           | Serilog.AspNetCore `RequestLoggingOptions.GetLevel`; the OpenTelemetry HTTP semantic conventions (a 4xx leaves a server span's status unset)                                                            |
| One request-logging middleware       | ASP.NET Core `app.UseHttpLogging()`; Serilog `app.UseSerilogRequestLogging()`                                                                                                                           |
| Event fields                         | pino `base` (`pino.d.ts:635`) puts fields on every line; Go `slog.Logger.With`. `eventFields()` reaches request and `withWideEvent()` events only, until #9041                                          |
| Keep every key of an error           | pino-std-serializers `err` copies each enumerable key and the members of an `AggregateError` (`lib/err.js:24-39`); winston's `errors` format and Sentry's `extraErrorData` copy each own enumerable key |
| Trace ids on log records             | `@opentelemetry/instrumentation-pino` reads `trace.getSpan(context.active())` (`instrumentation.mjs:80`)                                                                                                |
| Sinks and a report of their failures | Serilog sinks and `SelfLog`; the OpenTelemetry `BatchLogRecordProcessor`                                                                                                                                |
| One event for a unit of work         | evlog `withEvlog` (Workers only, `dist/workers.d.mts:107`); OpenTelemetry `tracer.startActiveSpan(name, fn)`; .NET `ILogger.BeginScope`                                                                 |

## Why no npm package does this

`npm search evlog` on 2026-12-17 gave 25 packages. evlog's own (`@evlog/cli`, `@evlog/telemetry` for one event for each CLI run, `@evlog/eve`, `@evlog/nuxthub`, `@evlog/signals`) do not set up a Hono server. The others are presets of one company for its own stack (`@equipe-tech/observability-evlog`, `@open-infra/telemetry-evlog`, `@patronage/launch-logging` for Workers, `@withsummon/observability`), or an alpha of one app (`@raypx-kit/logger` 0.0.0-alpha.5).

## API

```ts
// @zukhruf/evlog: imports evlog only; @zukhruf/async is a dependency because the ./hono declarations name its Clock
export function serverPreset(): EvlogConfig;

export function eventFields(
  fields: Readonly<Record<string, string>>,
): EvlogPlugin;

export class RemoteSink implements AsyncDisposable {
  constructor(
    name: string,
    send: DrainFn, // evlog/toolkit: the type evlog's adapters return
    options?: { allowedFields?: AllowedFields },
  );
  plugin(): EvlogPlugin;
  flush(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export class AllowedFields {
  constructor(keys: readonly string[]);
}

export class LogsDroppedWarning extends Error {
  constructor(
    sink: string,
    count: number,
    reason: DrainDropReason,
    options?: ErrorOptions,
  );
  readonly code: 'ZUKHRUF_EVLOG_LOGS_DROPPED';
  readonly detail: string; // `sink: <sink>`, which Node prints with the warning
  readonly sink: string;
  readonly count: number;
  readonly reason: DrainDropReason; // evlog/pipeline
}

export function withWideEvent<T>(
  name: string,
  work: (log: AuditableLogger) => Promise<T>,
): Promise<T>;

// @zukhruf/evlog/hono: hono is an optional peer; the app registers hono/context-storage
export function requestLogging(config: EvlogConfig): MiddlewareHandler;
declare module 'hono' {
  // the variables requestLogging() sets; an app writes no block of its own
  interface ContextVariableMap extends RequestIdVariables {
    log: EvlogVariables['Variables']['log'];
  }
}
export function wideEventRoute(): string | undefined;
export function clientLogs(options: {
  config: EvlogConfig;
  budget: { events: number; windowMs: number };
  clock: Clock;
}): Hono;

// @zukhruf/evlog/opentelemetry: @opentelemetry/api, @opentelemetry/sdk-trace and @opentelemetry/sdk-logs are optional peers
export function traceContext(): EvlogPlugin;
export function removeErrorText(): SpanProcessor; // @opentelemetry/sdk-trace
export function logSpanAttributes(names: readonly string[]): SpanProcessor; // @opentelemetry/sdk-trace
export function sendLogRecordsToEvlog(): LogRecordProcessor; // @opentelemetry/sdk-logs

// @zukhruf/evlog/better-auth: better-auth and hono are optional peers (it loads hono/context-storage)
export type AuthOperationContext = Pick<
  HookEndpointContext,
  'path' | 'request'
> & { context: Pick<AuthContext, 'baseURL'> };
export function nameAuthOperation(ctx: AuthOperationContext): void;
export function betterAuthLogger(): Logger; // better-auth's Logger

// @zukhruf/evlog/otlp: evlog's own drain, until evlog gives an event of no request its text (ADR 0006)
export function createOTLPDrain(
  config: Partial<OTLPConfig> & { serviceName: string }, // evlog/otlp
): DrainFn;

// @zukhruf/evlog/google-cloud: until evlog has a Cloud Logging adapter (ADR 0006);
// set evlog's silent: true with it
export function createCloudLoggingDrain(options: {
  projectId: string; // Cloud Logging links a line to its trace only through projects/<projectId>/traces/<trace id>
  stream?: Writable; // process.stdout by default
}): DrainFn;
```

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-the-package-sets-up-evlog-for-node-servers-with-hono-on-evlogs-own-extension-points.md): the package sets up evlog for Node servers with Hono, on evlog's own extension points.
- [ADR 0002](./docs/adr/0002-the-level-of-a-request-follows-its-http-status.md): the level of a request follows its HTTP status.
- [ADR 0003](./docs/adr/0003-log-sinks-compose-evlog-adapters-report-drops-as-a-warning-and-flush-remote-sinks-first.md): log sinks compose evlog adapters, report drops as a warning, and flush remote sinks first (superseded by ADR 0009).
- [ADR 0004](./docs/adr/0004-request-logging-is-one-middleware-that-reads-the-request-through-hono-context-storage.md): request logging is one middleware that reads the request through Hono's context storage.
- [ADR 0005](./docs/adr/0005-a-unit-of-work-outside-a-request-is-one-wide-event-on-evlogs-toolkit.md): a unit of work outside a request is one wide event on evlog's toolkit.
- [ADR 0006](./docs/adr/0006-three-gaps-of-evlog-are-worked-around-here-until-evlog-fixes-them.md): three gaps of evlog are worked around here until evlog fixes them.
- [ADR 0007](./docs/adr/0007-evlogs-default-enrichers-are-on-in-every-app.md): evlog's default enrichers are on in every app (superseded in part by ADR 0013).
- [ADR 0008](./docs/adr/0008-the-fields-on-every-event-live-on-log-sinks.md): the fields on every event live on `LogSinks` (superseded by ADR 0009).
- [ADR 0009](./docs/adr/0009-each-sink-is-its-own-drain-plugin-and-the-fields-of-every-event-are-their-own-plugin.md): each sink is its own drain plugin, and the fields of every event are their own plugin (superseded in part on 2026-12-27: the file sink left).
- [ADR 0010](./docs/adr/0010-an-error-keeps-its-own-scalar-fields-and-those-of-its-causes.md): an error keeps its own scalar fields and those of its causes.
- [ADR 0011](./docs/adr/0011-errors-go-to-a-sentry-protocol-tracker-as-issues-only-until-evlog-has-the-option.md): errors go to a Sentry-protocol tracker as issues only, until evlog has the option (superseded by ADR 0012).
- [ADR 0012](./docs/adr/0012-errors-reach-a-sentry-protocol-tracker-through-evlogs-own-sender-given-the-errors-only.md): errors reach a Sentry-protocol tracker through evlog's own sender, given the errors only.
- [ADR 0013](./docs/adr/0013-tracecontext-takes-the-ids-of-a-request-when-the-request-starts.md): `traceContext()` takes the ids of a request when the request starts.
- [ADR 0014](./docs/adr/0014-the-error-text-of-a-span-is-removed-by-a-span-processor-of-this-package.md): the error text of a span is removed by a span processor of this package.
- [ADR 0015](./docs/adr/0015-the-route-template-stands-for-the-address-of-a-request.md): the route template stands for the address of a request.
- [ADR 0016](./docs/adr/0016-the-log-records-of-opentelemetry-go-through-evlog.md): the log records of OpenTelemetry go through evlog.
- [ADR 0017](./docs/adr/0017-a-span-processor-copies-named-span-attributes-to-the-log-event-of-the-request.md): a span processor copies named span attributes to the log event of the request.
