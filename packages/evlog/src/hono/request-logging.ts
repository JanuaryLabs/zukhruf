import {
  type EnrichContext,
  type EvlogConfig,
  toMiddlewareOptions,
} from 'evlog';
import { type EvlogVariables, evlog } from 'evlog/hono';
import type { BaseEvlogOptions } from 'evlog/toolkit';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { type RequestIdVariables, requestId } from 'hono/request-id';
import { routePath } from 'hono/route';

// The variables that requestLogging() sets, declared beside it as Hono's own
// middlewares declare theirs (hono/request-id, hono/jwt): a host that imports
// requestLogging() reads c.var.log and c.var.requestId typed, with no declare
// block of its own. log is always set: an excluded route gets evlog's no-op
// logger.
declare module 'hono' {
  interface ContextVariableMap extends RequestIdVariables {
    log: EvlogVariables['Variables']['log'];
  }
}

// One middleware for the four steps of request logging, in a fixed order
// (ADR 0004): evlog's middleware, Hono's requestId() echoing evlog's id, then,
// after the handler, the route template and the status of a client that left.
// The calls are nested, not composed with hono/combine's every(): every()
// runs its own compose, which writes the indexes of its own list into
// c.req.routeIndex.
export function requestLogging(config: EvlogConfig): MiddlewareHandler {
  const options = toMiddlewareOptions<BaseEvlogOptions>(config);
  const logging = evlog({
    ...options,
    // Also what makes evlog 2.41.0's forkBackgroundLogger() give a log.fork()
    // event to the plugins: without an enrich or a drain in the options, or a
    // drain of initLogger(), it gives it to none.
    enrich: async (context) => {
      showRouteAsPath(context);
      await options.enrich?.(context);
    },
  });
  const echoId = requestId({ generator: evlogRequestId });
  return (c: Context<EvlogVariables, string>, next) =>
    logging(c, async () => {
      await echoId(c, () => afterHandler(c, next));
    });
}

// An address can hold a secret or an id (/reset-password/<token>), and evlog
// cannot tell which part. The route template can stand for it: OpenTelemetry
// asks to scrub url.path the same way. An event with no route, of a request that
// nothing answered or of a log.fork(), has no path. This runs before the console
// and each sink get the event.
function showRouteAsPath({ event }: EnrichContext): void {
  if (typeof event.route === 'string') event.path = event.route;
  else delete event.path;
}

// Hono's requestId() calls the generator only when the incoming X-Request-Id
// is missing or fails its own check (at most 255 characters of [\w\-=]).
// evlog takes that header unchecked (evlog/hono index.mjs:12), so an id equal
// to the header is one Hono refused: it is replaced on the wide event too.
// An excluded route gets evlog's no-op logger, whose context is empty
// (evlog/hono index.mjs:46-49, noopLogger.getContext()), so it gets an id of
// its own.
function evlogRequestId(c: Context<EvlogVariables>): string {
  const log = c.var.log;
  const id = log.getContext().requestId;
  if (typeof id === 'string' && id !== c.req.header('x-request-id')) return id;
  const fresh = crypto.randomUUID();
  log.set({ requestId: fresh });
  return fresh;
}

async function afterHandler(
  c: Context<EvlogVariables>,
  next: Next,
): Promise<void> {
  // When no route answers, Hono's compose writes notFound's response while
  // c.req.routeIndex still points at the last matched middleware, which called
  // next(). When that is this one, the request has no route.
  const own = c.req.routeIndex;
  const index = await answeringRouteIndex(c, next);
  const log = c.var.log;
  // A route that a handler set wins, such as an auth operation behind a
  // catch-all route.
  if (
    log.getContext().route === undefined &&
    index !== undefined &&
    index !== own
  ) {
    const route = routePath(c, index);
    if (route !== '') log.set({ route });
  }
  // The client left: @hono/node-server aborts the request's signal. nginx
  // names this 499 (client closed request); the level rule logs a 4xx at warn.
  if (c.req.raw.signal.aborted) c.res = new Response(null, { status: 499 });
}

async function answeringRouteIndex(
  c: Context,
  next: Next,
): Promise<number | undefined> {
  using answered = watchAnsweringRoute(c);
  await next();
  return answered.index;
}

// Hono 5 restores c.req.routeIndex when next() returns (honojs/hono#4424), so
// routePath(c) after next() names this middleware's own route, and
// routePath(c, -1) names the last matched route, such as a catch-all after
// the handlers. #4424 closed honojs/hono#4196 with that routePath(c, -1),
// so Hono still has no API for the route that answered.
// Its compose sets c.res right after the answering handler returns, or after
// onError handled its throw, while c.req.routeIndex still points at that
// handler; a middleware that sets c.res after its next() comes later. So the
// index at the first write of c.res is the answering route's.
function watchAnsweringRoute(c: Context): {
  readonly index: number | undefined;
  [Symbol.dispose](): void;
} {
  const res = resAccessor(c);
  let index: number | undefined;
  const unwatch = () => Reflect.deleteProperty(c, 'res');
  Object.defineProperty(c, 'res', {
    configurable: true,
    get: res.get,
    set: (response: Response) => {
      index = c.req.routeIndex;
      unwatch();
      res.set(response);
    },
  });
  return {
    get index() {
      return index;
    },
    [Symbol.dispose]: () => {
      unwatch();
    },
  };
}

function resAccessor(c: Context): {
  readonly get: () => unknown;
  readonly set: (response: Response) => void;
} {
  const prototype: unknown = Object.getPrototypeOf(c);
  if (typeof prototype === 'object' && prototype !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'res');
    if (descriptor?.get !== undefined && descriptor.set !== undefined)
      return {
        get: (): unknown => Reflect.get(prototype, 'res', c),
        set: (response) => {
          Reflect.set(prototype, 'res', response, c);
        },
      };
  }
  throw new TypeError(
    "Hono's Context has no res accessor on its prototype: this version of Hono is not supported",
  );
}
