import {
  type EvlogConfig,
  type IngestPayload,
  type LogLevel,
  createLogger,
  getEnvironment,
  toMiddlewareOptions,
} from 'evlog';
import {
  type BaseEvlogOptions,
  extractSafeHeaders,
  isPlainObject,
  resolveMiddlewarePluginRunner,
  runEnrichAndDrain,
} from 'evlog/toolkit';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import type { Clock } from '@zukhruf/async';

const LEVELS: readonly LogLevel[] = [
  'info',
  'error',
  'warn',
  'debug',
  'fatal',
  'trace',
];

// evlog's ingest route checks the same ISO 8601 form
// (runtime/server/routes/_evlog/ingest.post.mjs).
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

// text2sql's renderer-log route bounds its body the same way.
const MAX_BODY_BYTES = 256 * 1024;

// Events from the app's own pages, on the contract of evlog's Nuxt ingest
// route (ADR 0004), in the batch that evlog/http's createHttpLogDrain sends:
// a JSON array of { event }. They run through the plugins, redaction and
// drain of the app's config, as requestLogging's events do. A broken page can
// send without end, so a fixed window caps the events of the whole process.
export function clientLogs(options: {
  config: EvlogConfig;
  budget: { events: number; windowMs: number };
  clock: Clock;
}): Hono {
  const { budget, clock } = options;
  const middleware = toMiddlewareOptions<BaseEvlogOptions>(options.config);
  let windowStart = Number.NEGATIVE_INFINITY;
  let used = 0;
  const app = new Hono();
  app.post('/', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
    if (c.req.header('sec-fetch-site') !== 'same-origin') {
      return c.text('Only same-origin requests are accepted', 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (error) {
      if (error instanceof SyntaxError) {
        return c.text('Invalid request body', 400);
      }
      throw error;
    }
    const batch = parseBatch(body);
    if (typeof batch === 'string') return c.text(batch, 400);

    const now = clock.performance.now();
    if (now - windowStart >= budget.windowMs) {
      windowStart = now;
      used = 0;
    }
    if (used + batch.length > budget.events) {
      return c.text('Too many client log events', 429);
    }
    used += batch.length;

    const request = { method: 'POST', path: c.req.path };
    const headers = extractSafeHeaders(c.req.raw.headers);
    const runner = resolveMiddlewarePluginRunner(middleware);
    for (const payload of batch) {
      if (runner.hasClientLog) {
        runner.runOnClientLog({ payload, request, headers });
      }
      const { timestamp, level } = payload;
      // A client never names the service or the environment: the process's
      // own environment overrides them, as in evlog's ingest route.
      // _deferDrain hands the enrichers and the drains to runEnrichAndDrain,
      // as evlog's createMiddlewareLogger does; emit() applies the sampling
      // of initLogger().
      const logger = createLogger(
        {
          ...clientFields(payload),
          ...getEnvironment(),
          source: 'client',
          _clientDuration: clientDuration(payload),
        },
        { _deferDrain: true },
      );
      logger.setLevel(level);
      const event = logger.emit();
      if (event === null) continue;
      event.timestamp = timestamp;
      // emit() writes the logger's own durationMs and duration over the
      // client's, so the client's pass its redaction under a key of their own.
      const duration = event._clientDuration;
      Reflect.deleteProperty(event, '_clientDuration');
      Reflect.deleteProperty(event, 'durationMs');
      Reflect.deleteProperty(event, 'duration');
      Object.assign(event, duration);
      await runEnrichAndDrain(
        event,
        { ...middleware, headers },
        request,
        204,
        runner,
      );
    }
    return c.body(null, 204);
  });
  return app;
}

// evlog 2.41.0's emit() keeps an event that has an audit record or
// _auditForceKeep whatever the sampling says. A browser may set neither, nor
// any other key that evlog keeps for itself, which all start with "_".
function clientFields(payload: IngestPayload): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(payload).filter(
      ([key]) => key !== 'audit' && !key.startsWith('_'),
    ),
  );
}

function clientDuration(payload: IngestPayload): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(payload).filter(
      ([key]) => key === 'durationMs' || key === 'duration',
    ),
  );
}

function parseBatch(body: unknown): IngestPayload[] | string {
  if (!Array.isArray(body) || body.length === 0) {
    return 'The body must be a non-empty array of { event }';
  }
  const batch: IngestPayload[] = [];
  for (const item of body) {
    const payload: unknown = isPlainObject(item) ? item.event : undefined;
    if (!isPlainObject(payload)) return 'Each item must hold an event object';
    const { timestamp, level } = payload;
    if (
      typeof timestamp !== 'string' ||
      !ISO_8601.test(timestamp) ||
      Number.isNaN(Date.parse(timestamp))
    ) {
      return 'Invalid timestamp: must be an ISO 8601 datetime string';
    }
    if (!isLogLevel(level)) {
      return `Invalid level: must be one of ${LEVELS.join(', ')}`;
    }
    batch.push({ ...payload, timestamp, level });
  }
  return batch;
}

function isLogLevel(value: unknown): value is LogLevel {
  return LEVELS.some((level) => level === value);
}
