import type { EvlogVariables } from 'evlog/hono';
import { tryGetContext } from 'hono/context-storage';

// The route of the current request's wide event: the route template once
// requestLogging() set it after the handler, or the route a handler set
// itself. Inside the handler, before either, it is undefined, as it is
// outside a request and before evlog's middleware ran.
export function wideEventRoute(): string | undefined {
  const log: EvlogVariables['Variables']['log'] | undefined =
    tryGetContext<EvlogVariables>()?.var.log;
  const route = log?.getContext().route;
  return typeof route === 'string' ? route : undefined;
}
