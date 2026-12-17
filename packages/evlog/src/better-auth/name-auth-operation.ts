import type { AuthContext, HookEndpointContext } from 'better-auth';
import type { EvlogVariables } from 'evlog/hono';
import { tryGetContext } from 'hono/context-storage';

// The fields of better-auth's hook context that name an operation.
export type AuthOperationContext = Pick<
  HookEndpointContext,
  'path' | 'request'
> & {
  context: Pick<AuthContext, 'baseURL'>;
};

// better-auth answers every call under one catch-all route, so the request's
// route would stay /api/auth/*. ctx.path is the endpoint's template
// (/reset-password/:token), so no token reaches the log. ctx.request is set
// only for a call through better-auth's router: a direct auth.api call inside
// another route leaves that route's name. The app calls it in its own
// hooks.before, which runs before any plugin's hooks (dispatch.mjs:162-188).
export function nameAuthOperation(ctx: AuthOperationContext): void {
  if (ctx.request === undefined || ctx.path === undefined) return;
  const basePath = new URL(ctx.context.baseURL).pathname;
  tryGetContext<EvlogVariables>()?.var.log.set({
    route: `${basePath}${ctx.path}`,
  });
}
