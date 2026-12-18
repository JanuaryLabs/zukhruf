// The files that node-app and pair wrote before the backend imported
// @zukhruf/evlog (#6701). move-backends-to-zukhruf-evlog rewrites a file only
// when it is still one of these, so it keeps their text after the generators
// stopped writing it.
import {
  answeringRouteImport,
  answeringRouteStep,
} from './move-backends-to-hono-5.ts';

/** src/app.ts as node-app wrote it. */
export const appTsBefore = `import { evlog } from 'evlog/hono';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { contextStorage } from 'hono/context-storage';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';

import { evlogMiddlewareOptions, evlogRequestContext } from './logging.ts';

const app = new Hono();

app.use(
  evlog(evlogMiddlewareOptions),
  evlogRequestContext(),
  // A browser origin gets CORS only when ALLOWED_ORIGINS lists it, in every
  // setup.
  cors({
    origin: (origin) => {
      // A request with no Origin header (a health check, a server call) needs
      // no CORS and never reads ALLOWED_ORIGINS.
      if (!origin) return '';
      const allowed = process.env.ALLOWED_ORIGINS.split(',');
      return allowed.map((entry) => entry.trim()).includes(origin)
        ? origin
        : '';
    },
    credentials: true,
  }),
  // Required by @sdk-it/hono/runtime's \`output\` helpers.
  contextStorage(),
);

app.use('/api/*', compress());

// Route modules register on the /api base path. Add new modules to this list;
// sdk-it documents each route that passes \`validate\` or \`openapi\` of
// @sdk-it/hono/runtime.
for await (const route of [import('./routes/healthz.route.ts')]) {
  route.default(app.basePath('/api'));
}

app.notFound((c) =>
  c.json(
    {
      error: 'Not Found',
      cause: {
        code: 'api/not-found',
        detail: 'The requested resource was not found',
        instance: c.req.path,
      },
    },
    404,
  ),
);

// The evlog middleware logs the error that reaches here, its cause included,
// and logging.ts sets the level from the status.
app.onError((error, c) => {
  if (error instanceof HTTPException) {
    return c.json({ error: error.message, cause: error.cause }, error.status);
  }
  // The log has the error; the response never carries it.
  return c.json(
    {
      error: 'Internal Server Error',
      cause: { code: 'api/internal', detail: 'Unexpected error' },
    },
    500,
  );
});

export default app;
`;

/** src/env.ts as node-app wrote it. */
export function envTsBefore(port: number): string {
  return `import z from 'zod';

import { logError } from './logging.ts';

const env = z.object({
  PORT: z.string().optional().default('${port}'),
  // The bind address: 127.0.0.1 in .env, 0.0.0.0 in the image.
  HOST: z.string().min(1),
  // Kept a string: process.env stays string-valued so the ProcessEnv
  // augmentation below remains compatible with every Node API typed against
  // it (child_process env, etc.). Parse lists at the use site.
  ALLOWED_ORIGINS: z.string().default(''),
  // The commit the image was built from (the BUILD_SHA build arg of the
  // Dockerfile). /api/healthz reports it, so a deploy can tell the new
  // container from the old one. A process that is not an image has none.
  BUILD_SHA: z.string().min(1).optional(),
  // logging.ts reads these two before this check runs. The folder of the log
  // files (unset: no file), and \`true\` for readable logs (unset: JSON lines).
  LOG_DIR: z.string().min(1).optional(),
  LOG_PRETTY: z.enum(['true', 'false']).optional(),
});

const parsed = env.safeParse(process.env);
if (!parsed.success) {
  logError(
    {
      event: 'environment.validation.failed',
      message:
        'Please check that all required environment variables are correctly set.',
    },
    parsed.error,
  );
  process.exit(1);
}
// Reassigning process.env to a plain object keeps the parsed (non-string)
// values intact; Node would stringify anything assigned to the real one.
process.env = Object.assign({}, process.env, parsed.data);

declare global {
  namespace NodeJS {
    interface ProcessEnv extends z.infer<typeof env> {}
  }
}
`;
}

/** src/logging.ts as node-app wrote it for Hono 5. */
export function loggingTsBefore(name: string): string {
  return `import { randomUUID } from 'node:crypto';

import {
  type DrainContext,
  type EnrichContext,
  createLogger,
  defineEvlog,
  initLogger,
  toLoggerConfig,
  toMiddlewareOptions,
} from 'evlog';
import { createFsDrain } from 'evlog/fs';
import type { EvlogHonoOptions, EvlogVariables } from 'evlog/hono';
import { createDrainPipeline } from 'evlog/pipeline';
import type { MiddlewareHandler } from 'hono';
${answeringRouteImport}

declare module 'hono' {
  interface ContextVariableMap {
    // Optional: an \`exclude\`d route has no request logger at all.
    log?: EvlogVariables['Variables']['log'];
    requestId?: string;
  }
}

// This module is imported by env.ts (to report validation failures), so it
// runs before the environment is validated and reads the raw variables. The
// log files go to LOG_DIR when it is set.
const logDir = process.env.LOG_DIR;
const fileDrain =
  logDir === undefined
    ? undefined
    : createDrainPipeline<DrainContext>({ batch: { size: 1 } })(
        createFsDrain({
          dir: logDir,
          maxFiles: 7,
          maxSizePerFile: 10 * 1024 * 1024,
        }),
      );

// evlog derives the level from the log calls, not from the response status:
// its Hono middleware logs each error that onError handled at error, and a
// handler that *returns* a 5xx logs at info. Enrichment runs after emit and
// before output and drain, with a mutable event. As the OpenTelemetry HTTP
// conventions treat a server span, a 4xx is the client's error: it logs at
// warn, and its error keeps the name, message, status and cause, not the
// stack.
function levelFromStatus({ event, response }: EnrichContext): void {
  const status = response?.status;
  if (status === undefined) return;
  if (status >= 500) {
    event.level = 'error';
  } else if (status >= 400 && event.level === 'error') {
    event.level = 'warn';
    if (typeof event.error === 'object' && event.error !== null) {
      Reflect.deleteProperty(event.error, 'stack');
    }
  }
}

const config = defineEvlog({
  service: '${name}',
  // Readable logs when LOG_PRETTY is true, JSON lines otherwise.
  pretty: process.env.LOG_PRETTY === 'true',
  redact: {
    paths: [
      'authorization',
      'cookie',
      'set-cookie',
      'password',
      'token',
      'apiKey',
      'connectionString',
      'databaseUrl',
    ],
  },
  drain: fileDrain,
  // evlog globs: \`*\` stops at \`/\`, \`**\` crosses it.
  exclude: ['/api/healthz', '/assets/**'],
  enrich: levelFromStatus,
});

initLogger(toLoggerConfig(config));

export const evlogMiddlewareOptions: EvlogHonoOptions =
  toMiddlewareOptions(config);

export async function flushLogs(): Promise<void> {
  await fileDrain?.flush();
}

// Gives every request one id (inbound X-Request-Id or a fresh UUID) that is
// echoed on the response, available as a context variable, and stamped on the
// wide event together with the matched route template. Register right after
// evlog() and before routes.
export function evlogRequestContext(): MiddlewareHandler {
  return async (context, next) => {
    const requestId = context.req.header('x-request-id') ?? randomUUID();
    context.set('requestId', requestId);
    context.header('X-Request-Id', requestId);
    const requestLogger = context.get('log');
    requestLogger?.set({ requestId });

    await next();

${answeringRouteStep}  };
}

export function logError(
  context: Record<string, unknown>,
  error: unknown,
): void {
  const event = createLogger(context);
  event.error(
    Error.isError(error)
      ? error
      : new Error('Non-Error value thrown', { cause: error }),
  );
  event.emit();
}
`;
}

/** src/server.ts as node-app wrote it. */
export const serverTsBefore = `#!/usr/bin/env tsx
// @nx-target-name: serve
import './startup.ts';

import { createTerminus } from '@godaddy/terminus';
import { serve } from '@hono/node-server';
import { log } from 'evlog';

import app from './app.ts';
import { flushLogs, logError } from './logging.ts';

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
// HOST is required (env.ts). .env binds 127.0.0.1: the dual-stack wildcard
// leaves the IPv4 address free for a stray local server to capture proxy
// traffic. The image binds 0.0.0.0.
const hostname = process.env.HOST;

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  log.info({
    event: 'server.started',
    port: info.port,
    address: info.address,
  });
});

// terminus answers /healthz before Hono sees the request and turns SIGTERM
// into a drained shutdown.
createTerminus(server, {
  healthChecks: { '/healthz': async () => ({ status: 'ok' }) },
  async onSignal() {
    log.info({ event: 'server.shutdown.started' });
    await flushLogs();
  },
  useExit0: true,
});

process.on('uncaughtException', (error) => {
  logError({ event: 'server.uncaught-exception' }, error);
  process.kill(process.pid, 'SIGTERM');
});

process.on('unhandledRejection', (reason) => {
  logError({ event: 'server.unhandled-rejection' }, reason);
  process.kill(process.pid, 'SIGTERM');
});
`;

/** src/routes/ui.route.ts as pair wrote it. */
export const uiRouteTsBefore = `import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';
import { compress } from 'hono/compress';
import { etag } from 'hono/etag';

import { logError } from '../logging.ts';

// Same-origin SPA shell from the web build in \`root\` (UI_ROOT): hashed
// assets are immutable (served precompressed when the web build emitted
// .br/.gz), and every other GET returns index.html so the client router owns
// the URL. A GET under /api/ goes on to the API routes and their notFound.
// It reads index.html once, at startup, and the process stops there when
// UI_ROOT names no web build.
export default async function (router: Hono, root: string): Promise<void> {
  const indexHtml = join(root, 'index.html');
  const html = await readIndexHtml(indexHtml);
  router.use(
    '/assets/*',
    serveStatic({
      root,
      precompressed: true,
      onFound: (_path, c) => {
        c.header('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }),
  );
  router.get('*', compress(), etag(), async (c, next) => {
    if (c.req.path.startsWith('/api/')) {
      await next();
      return;
    }
    return c.html(html);
  });
}

async function readIndexHtml(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf-8');
  } catch (error) {
    if (!(Error.isError(error) && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
    logError(
      {
        event: 'ui.build.missing',
        message: \`UI_ROOT names no web build: \${path} does not exist. Build the web app, or unset UI_ROOT.\`,
      },
      error,
    );
    process.exit(1);
  }
}
`;
