import {
  type AuthContext,
  BetterAuthError,
  type BetterAuthPlugin,
  type GenericEndpointContext,
} from 'better-auth';
import {
  APIError,
  createAuthMiddleware,
  getAuthoritativeSessionFromCtx,
  isAPIError,
} from 'better-auth/api';
import { makeSignature } from 'better-auth/crypto';
import {
  TWO_FACTOR_ERROR_CODES,
  type TwoFactorOptions,
} from 'better-auth/plugins/two-factor';

/** The endpoint of better-auth's two-factor plugin that checks a TOTP code. */
const VERIFY_TOTP = '/two-factor/verify-totp';

/**
 * The cookie that holds a sign-in's pending two-factor challenge, named as
 * better-auth's `TWO_FACTOR_COOKIE_NAME`
 * (better-auth/dist/plugins/two-factor/constant.mjs:2). No export of
 * better-auth gives it: `better-auth/plugins/two-factor` exports only
 * `TWO_FACTOR_ERROR_CODES`, `twoFactor` and `twoFactorClient`, and
 * `./plugins`, `./cookies`, `./api`, `./crypto` and `./test` do not name it.
 * The sign-in replay test fails when the name drifts.
 */
const TWO_FACTOR_COOKIE = 'two_factor';

/**
 * How many time steps on each side of the current one better-auth accepts a
 * code: it calls `verify(code)` with no options
 * (better-auth/dist/plugins/two-factor/totp/index.mjs:160), so the window is
 * the default of `@better-auth/utils/otp` (dist/otp.mjs:38). No export gives
 * it.
 */
const WINDOW = 1;

/**
 * The time step of the twoFactor plugin, in seconds. better-auth reads it as
 * `options?.period || 30` (better-auth/dist/plugins/two-factor/totp/index.mjs:38):
 * `twoFactor()` takes its options as optional and `totpOptions.period` is
 * optional, so the value can be absent, and `||` (not `??`) turns a 0 into 30
 * as better-auth does. A guard without the twoFactor plugin is a mistake in
 * the host's setup, so it fails when better-auth starts.
 */
function totpPeriod(context: AuthContext): number {
  const twoFactor = context.getPlugin('two-factor');
  if (twoFactor === null)
    throw new BetterAuthError(
      'totpReplayGuard needs the twoFactor plugin of better-auth',
    );
  return totpStep(twoFactor.options);
}

function totpStep(options: TwoFactorOptions | undefined): number {
  return (options?.totpOptions?.period ?? 30) || 30;
}

/**
 * The user whose code this request checks, found the way better-auth's
 * `verifyTwoFactor` finds them: the session, or else the signed two-factor
 * cookie of a sign-in and the verification value it names. `null` when the
 * request has neither; better-auth then refuses it itself.
 */
async function verifyingUser(
  ctx: GenericEndpointContext,
): Promise<string | null> {
  const session = await getAuthoritativeSessionFromCtx(ctx);
  if (session !== null) return session.user.id;
  const cookie = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE);
  const challenge = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (typeof challenge !== 'string' || challenge === '') return null;
  const pending =
    await ctx.context.internalAdapter.findVerificationValue(challenge);
  return pending === null ? null : pending.value;
}

/**
 * The verification identifier of one user's one code: an HMAC keyed by the
 * auth secret, so the table never holds a code.
 */
async function usedCodeIdentifier(
  ctx: GenericEndpointContext,
): Promise<string | null> {
  const body: unknown = ctx.body;
  if (typeof body !== 'object' || body === null || !('code' in body))
    return null;
  const { code } = body;
  if (typeof code !== 'string') return null;
  const userId = await verifyingUser(ctx);
  if (userId === null) return null;
  const signature = await makeSignature(
    `${userId}:${code}`,
    ctx.context.secret,
  );
  return `totp-replay-guard-${signature}`;
}

/**
 * Claims a used code: a row of better-auth's verification table that
 * `reserveVerificationValue` writes, so the first caller creates it and every
 * later caller gets `false`. A row past its expiry
 * still holds the deterministic key until better-auth's cleanup removes it
 * (never, under `verification.disableCleanup`), so the row is deleted only
 * while it has expired at `now`, and the claim tried once more. A row that
 * has not expired, also one that another request wrote in between, stays, so
 * the retry fails and only one request wins.
 */
async function claim(
  context: AuthContext,
  identifier: string,
  now: number,
  expiresAt: Date,
): Promise<boolean> {
  const verifications = context.internalAdapter;
  const data = { identifier, value: 'used', expiresAt };
  if (await verifications.reserveVerificationValue(data)) return true;
  const found = await verifications.findVerificationValue(identifier);
  if (found !== null)
    await context.adapter.deleteMany({
      model: 'verification',
      where: [
        { field: 'id', value: found.id },
        { field: 'expiresAt', operator: 'lt', value: new Date(now) },
      ],
    });
  return verifications.reserveVerificationValue(data);
}

/**
 * The time of a claim and its end, the start of time step
 * `floor(now / period) + 2 * WINDOW + 2`. The code can match the step before,
 * the step of, or the step after better-auth's own read of the clock, which can
 * be one step later than this one; the claim lasts until none of them can.
 */
function claimTimes(
  clock: { readonly Date: { now(): number } },
  period: number,
): { now: number; expiresAt: Date } {
  const step = period * 1000;
  const now = clock.Date.now();
  return {
    now,
    expiresAt: new Date((Math.floor(now / step) + 2 * WINDOW + 2) * step),
  };
}

/**
 * A claim needs a row in the database: `reserveVerificationValue` throws when
 * verification values live only in secondary storage
 * (better-auth/dist/db/internal-adapter.mjs:991). The guard fails when
 * better-auth starts instead of at the first sign-in.
 */
function requireDatabaseVerification(context: AuthContext): void {
  const { secondaryStorage, verification } = context.options;
  if (secondaryStorage !== undefined && verification?.storeInDatabase !== true)
    throw new BetterAuthError(
      'totpReplayGuard needs verification values in the database: set verification.storeInDatabase to true with secondaryStorage',
    );
}

/**
 * A better-auth plugin that accepts each TOTP code once per user, as RFC 6238
 * section 5.2 requires: better-auth's two-factor plugin accepts one code for
 * every request inside its window. Before `/two-factor/verify-totp` runs, the
 * guard claims the user's code in the verification table, until the code can
 * no longer pass; a code already claimed is refused as a wrong code is. When
 * better-auth refuses the code, the claim is released.
 */
export function totpReplayGuard() {
  return {
    id: 'totp-replay-guard',
    init(context) {
      totpPeriod(context);
      requireDatabaseVerification(context);
    },
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === VERIFY_TOTP,
          handler: createAuthMiddleware(async (ctx) => {
            const identifier = await usedCodeIdentifier(ctx);
            if (identifier === null) return;
            // better-auth reads its steps from the real Date.now()
            // (@better-auth/utils/dist/otp.mjs:40) and takes no clock, so the
            // claim reads the same real time (root ADR 0004:43).
            const { now, expiresAt } = claimTimes(
              globalThis,
              totpPeriod(ctx.context),
            );
            if (await claim(ctx.context, identifier, now, expiresAt)) return;
            throw APIError.from(
              'UNAUTHORIZED',
              TWO_FACTOR_ERROR_CODES.INVALID_CODE,
            );
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ctx.path === VERIFY_TOTP,
          handler: createAuthMiddleware(async (ctx) => {
            if (!isAPIError(ctx.context.returned)) return;
            const identifier = await usedCodeIdentifier(ctx);
            if (identifier === null) return;
            await ctx.context.internalAdapter.deleteVerificationByIdentifier(
              identifier,
            );
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
