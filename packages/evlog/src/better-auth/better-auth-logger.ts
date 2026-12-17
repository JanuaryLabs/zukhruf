import type { Logger } from 'better-auth';
import { log } from 'evlog';
import type { EvlogVariables } from 'evlog/hono';
import { tryGetContext } from 'hono/context-storage';

// better-auth's levels are evlog's (it gives its success level as info). Inside
// a request a message joins the request's wide event; outside, such as at
// boot, it is an event of its own. better-auth passes the failure itself as an
// argument (oauth2/state.mjs:53): given to evlog as the error, its code
// survives. The other arguments are kept under betterAuth.detail.
export function betterAuthLogger(): Logger {
  return {
    log(level, message, ...args: unknown[]) {
      const error = args.find((arg) => Error.isError(arg));
      const detail = args.filter((arg) => arg !== error);
      const fields =
        detail.length === 0 ? undefined : { betterAuth: { detail } };
      const request = tryGetContext<EvlogVariables>()?.var.log;
      if (request === undefined) {
        log[level]({
          tag: 'better-auth',
          message,
          ...(error !== undefined && { error }),
          ...fields,
        });
      } else if (level === 'error') {
        request.error(error ?? message, fields);
      } else {
        request[level](message, fields);
      }
    },
  };
}
