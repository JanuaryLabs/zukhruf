/** The line of app.ts above which a generator registers a route. */
export const notFoundMarker = '\napp.notFound((c) =>';

/** The lines of app.ts that mount the route modules on /api. `modules` is their list, each an `import()`. */
export function apiRoutesTs(modules: string): string {
  return `const api = new Hono();
for (const route of await Promise.all([${modules}])) {
  route.default(api);
}
app.route('/api', api);
`;
}

export const appTs = `import { httpInstrumentationMiddleware } from '@hono/otel';
import { requestLogging, wideEventRoute } from '@zukhruf/evlog/hono';
import { Hono } from 'hono';
import { except } from 'hono/combine';
import { compress } from 'hono/compress';
import { contextStorage } from 'hono/context-storage';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';

import { config } from './logging.ts';

const app = new Hono();

app.use(
  // requestLogging() and the \`output\` helpers of @sdk-it/hono/runtime read
  // the request through the context storage.
  contextStorage(),
  // A health probe gets no span.
  except(
    '/api/healthz',
    httpInstrumentationMiddleware({
      getRoute: wideEventRoute,
      // The route stands for the URL, which can hold an id or a token.
      getUrlFull: (c) => new URL(c.req.url).origin,
      spanNameFactory: (c) =>
        \`\${c.req.method} \${wideEventRoute() ?? routePath(c)}\`,
    }),
  ),
  requestLogging(config),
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
);

app.use('/api/*', compress());

// Route modules register on the /api base path. Add new modules to this list;
// sdk-it documents each route that passes \`validate\` or \`openapi\` of
// @sdk-it/hono/runtime.
${apiRoutesTs("import('./routes/healthz.route.ts')")}${notFoundMarker}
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

// requestLogging() logs the error that reaches here, its cause included, and
// sets the level from the status.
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
