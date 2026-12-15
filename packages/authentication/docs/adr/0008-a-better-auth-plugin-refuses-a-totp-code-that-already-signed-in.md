# A better-auth plugin refuses a TOTP code that already signed in

Status: Proposed 2026-12-15 (backlog #5252).

Decision-makers:

- Ezz, on the two splits that the evidence did not decide. On 2026-11-22 he chose a guard in this package over a public post upstream, and said "just file it for now" (#5252). On 2026-12-15 he chose, in a dialog, the option "authentication subpath": a new `./better-auth` subpath of this package, with an ADR that widens its charter.
- The Meddit session proposed the design on 2026-11-22 and recorded it in #5252: a plugin that stores a hash of the user and the code after a successful `/two-factor/verify-totp`, and refuses the same code while the record is unexpired. This decision departs from it: the guard claims the code in a before hook, because an after hook runs once better-auth has reset the lockout counter, used up the pending challenge and made the session.
- The zukhruf session of #5252, from the evidence below, on 2026-12-15:
  - It chose the cookie literal, the period and window, and `reserveVerificationValue`.
  - It accepted the conditional delete of an expired row, which replaced a consume after the Postgres race test showed that the consume let two sign-ins through.
  - It dropped a public clock option under root [ADR 0004](../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md), line 43, because the time of the TOTP steps is better-auth's.

better-auth's two-factor plugin (1.7.30, the installed version; 1.7.27 and 1.8.0-beta.13 are the same) checks a TOTP code at `POST /two-factor/verify-totp` with `createOTP(secret, { period, digits }).verify(ctx.body.code)` (`dist/plugins/two-factor/totp/index.mjs:157-160`). It stores no used time step. So one code passes every sign-in inside its window. Meddit saw three sign-ins on one code in one 30-second step. RFC 6238 §5.2 says: "the verifier MUST NOT accept the second attempt of the same OTP after the successful validation has been issued for the first OTP". Every host of the package is open to it: Meddit, text2sql, thing and blackboard.

The endpoint does these steps in order:

1. `verifyTwoFactor` finds the user (`verify-two-factor.mjs:11-25`). With a session, it reads the session. Otherwise it reads the signed `two_factor` cookie of the sign-in, and then the verification value that the cookie names, whose `value` is the user id.
2. It checks the account lockout and the attempts of the challenge (`totp/index.mjs:149-150`).
3. It checks the code (`:157-160`).
4. On success, it zeroes the lockout counter (`:170`), consumes the challenge (`verify-two-factor.mjs:28`) and creates the session (`:33`).

## Decision

- **The package gets a third subpath, `@zukhruf/authentication/better-auth`.** It exports `totpReplayGuard()`, a better-auth plugin with no options with the id `totp-replay-guard`. `better-auth` becomes an optional peer (`^1.7.30`, the newest stable release), like `hono` and `react-router`. This widens the charter of [ADR 0001](./0001-the-package-is-zukhruf-authentication-an-island-that-takes-hono-and-react-router-as-peers.md): the package imported nothing from better-auth, and now one subpath does. The Hono and React Router subpaths still import nothing from better-auth (`src/package.test.ts`).
- **The guard is a `hooks.before` on `/two-factor/verify-totp`.** It runs before step 1, so a refused code changes nothing. No session is created, the challenge stays, and the lockout counter keeps its count.
- **The guard finds the user as `verifyTwoFactor` does.** With a session, it calls `getAuthoritativeSessionFromCtx` of `better-auth/api`. Otherwise it reads the signed cookie, with `ctx.context.createAuthCookie('two_factor')` and `ctx.getSignedCookie(name, ctx.context.secret)`, and then calls `internalAdapter.findVerificationValue`.
  - The literal `'two_factor'` is a copy of `TWO_FACTOR_COOKIE_NAME` (`dist/plugins/two-factor/constant.mjs:2`). No export gives it. `better-auth/plugins/two-factor` exports only `TWO_FACTOR_ERROR_CODES`, `twoFactor` and `twoFactorClient` (`index.mjs:386`), and `./plugins`, `./cookies`, `./api`, `./crypto` and `./test` do not name it. A sign-in replay test fails when the name drifts.
  - When the request has neither a session nor a challenge, the guard claims nothing, and better-auth refuses the request itself.
- **A used code is a claim made with better-auth's own `internalAdapter.reserveVerificationValue`.** better-auth documents that function as the first-writer-wins gate "for replay tombstones (a SAML assertion id, a JWT `jti`)" (`dist/db/internal-adapter.mjs:963-989`). The gate is a deterministic primary key, so of two requests with one code, only one creates the row.
  - The identifier is `totp-replay-guard-` followed by `makeSignature(userId + ':' + code, ctx.context.secret)` of `better-auth/crypto`, an HMAC-SHA-256 under the auth secret. The table never holds a code, and a leaked table cannot be searched for six-digit codes without the secret.
  - The claim needs no new column and no migration.
- **A claim lasts until the start of time step `floor(now / period) + 2·window + 2`.**
  - The period is read from the configured plugin, as better-auth reads it: `getPlugin('two-factor').options?.totpOptions?.period || 30` (`totp/index.mjs:38`). `twoFactor()` takes optional options, `period` is optional, and better-auth uses `||`, so a 0 becomes 30 there too.
  - The window is 1. better-auth calls `verify(code)` with no options (`totp/index.mjs:160`), so the window is the default of `@better-auth/utils/otp` (`dist/otp.mjs:38`). No export gives the window.
  - A code accepted at step `c` was made at step `c-1`, `c` or `c+1`. It can pass again until step `c+2` ends.
  - better-auth reads the clock after the guard does, and that read can fall one step later. The claim therefore lasts one more step, until step `c+4` starts. A longer claim costs nothing: it refuses only the same code for the same user.
- **A claim that has not expired refuses the code with better-auth's own wrong-code answer.** That answer is `APIError.from('UNAUTHORIZED', TWO_FACTOR_ERROR_CODES.INVALID_CODE)`, the error of a wrong code (`verify-two-factor.mjs:12-14`, `totp/index.mjs:168`). Its body is the body of a wrong code. It is not identical, though: the guard refuses before better-auth counts, so a refused replay counts toward neither the account lockout nor the five attempts of the sign-in, and a wrong code counts toward both (see Consequences).
- **An expired row is deleted while it is still expired, and the claim is tried once more.** An expired row still holds the key until better-auth's cleanup removes it, and under `verification.disableCleanup` nothing does; the same code comes round about once in a million steps. When the reserve fails, the guard reads the row with `findVerificationValue` and deletes it through `ctx.context.adapter.deleteMany` with two conditions, its `id` and `expiresAt < now`, then reserves again. A row that has not expired is left as it is, also one that another request wrote in between, so the retry fails and one request wins. One path serves both cases: a live row refuses because the conditional delete leaves it.
- **A failed verify releases its claim.** A `hooks.after` on the same path deletes the claim when `ctx.context.returned` is an `APIError`. That covers a wrong code, a lockout and a code that is not enabled. better-auth runs after hooks on an `APIError` of the endpoint (`dist/api/dispatch.mjs:256-266`). So a wrong code sent twice counts twice toward the lockout.
- **The guard reads the real time, as better-auth does, and takes no clock.**
  - better-auth reads its steps from `Date.now()` (`@better-auth/utils/dist/otp.mjs:40`) and takes no clock. A claim on any other clock would disagree with better-auth's steps and expiries.
  - Root [ADR 0004](../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md), line 43, puts the time that a third-party package keeps outside our code: "A timer inside a third-party package … is outside our code."
  - The lint rule `island/no-ambient-time` (`packages/eslint/src/island/no-ambient-time.ts:16-17`) says: "Code that runs on real time on purpose gives `globalThis` to a clock-taking function, as an app does.". So the claim's times come from an internal function that takes `{ Date: { now(): number } }`, and the plugin gives it `globalThis`. Tests move a claim into the past through better-auth's own adapter instead of moving the clock.
- **A guard that cannot work fails when better-auth starts.**
  - Without the `twoFactor` plugin: `BetterAuthError('totpReplayGuard needs the twoFactor plugin of better-auth')`.
  - With `secondaryStorage` and without `verification.storeInDatabase: true`, `reserveVerificationValue` throws (`internal-adapter.mjs:991`). The guard checks the same condition in `init` and throws a `BetterAuthError` that asks for `storeInDatabase: true`, so the host learns it at start, not at its first sign-in.

## Considered Options

- **An after hook, or a `databaseHooks.session.create.before`.** Both run after step 4 has zeroed the lockout counter and consumed the challenge. A refused replay would then reset the lockout, which NIST SP 800-63B §5.2.2 caps, and it would end the real user's pending sign-in.
- **Find the row, then create it.** Two requests with one code can both find nothing and both pass. The Postgres race test catches it.
- **Consume an expired row with `consumeVerificationValue`, and put a live one back.** The main session chose it on 2026-12-15, before the Postgres race test existed. Consume deletes a live row too, and between that delete and the put-back another request can reserve: on Postgres, 2 of 8 concurrent sign-ins after an expired claim signed in. A variant that consumed before it read let 4 of 8 through on node:sqlite. The conditional delete leaves a live row in place, so the gap does not exist.
- **A hash from `node:crypto`.** `makeSignature` of `better-auth/crypto` gives the same HMAC under the same secret.
- **Options for the period and the window.** They could disagree with the `twoFactor` plugin. The period is read from that plugin, and the window is better-auth's constant.
- **A key of the code alone.** Two users with the same code in one window would refuse each other.
- **A post upstream.** Ezz chose the guard (2026-11-22).
- **A public `clock` option.** A host could give a clock that disagrees with better-auth's `Date.now()`, and ADR 0004:43 puts better-auth's time outside our code.
- **The lint rule turned off, on the line or in the eslint config.** `noInlineConfig` refuses a directive, and an off block hides every later read of the time in the file. The rule's own doc names the way: `globalThis` given to a clock-taking function.

## Consequences

- Each host adds `totpReplayGuard()` after `twoFactor()` in `plugins`. The guard needs no migration.
- **A refused replay can be told apart from a wrong code.** The status and the body are the same. But a wrong code counts toward the account lockout and the five attempts of a sign-in, and a refused replay counts toward neither. A caller with the password can send wrong codes until one more would lock, then send a code: if it is refused and the next attempt is not locked, the code was a replay. What that caller learns is that the code was right within its window, which the sign-in that used it already proved. Counting the replay would let a replay of an old code lock the account. The session of #5252 accepted this on 2026-12-15.
- **A host whose verification values live only in secondary storage does not start.** That is a host with `secondaryStorage` and without `verification.storeInDatabase: true`. It sets `storeInDatabase: true` to use the guard. No host of the package uses secondary storage today.
- The memory adapter does not enforce a primary key (`@better-auth/memory-adapter/dist/index.mjs:268-271`), so a claim there is best effort, as better-auth documents (`internal-adapter.mjs:986-988`). The tests run on node:sqlite and on Postgres.
- A claim can stay behind until it expires:
  - when the endpoint throws something other than an `APIError`;
  - when a later before hook answers the request itself;
  - when better-auth consumes the challenge after its fifth attempt, which leaves the after hook no user to find.

  The only cost is that the same code is refused for that user until the claim expires.

- The cookie literal and the window are copies of better-auth constants. The replay test catches a rename of the cookie. Nothing catches a change of the window.

## Confirmation

`src/better-auth.test.ts` drives a real better-auth 1.7.30 through `auth.handler`, migrated by better-auth's own `getMigrations`. Nine tests run on node:sqlite and two on Postgres 18, through the `Postgres` fixture of `@zukhruf/testing/postgres`.

A sign-in:

- is refused on a replay, with the same body as a wrong code and no session cookie;
- signs in with the code of the next step after a used code;
- signs in with a code whose claim has expired, under `disableCleanup`, and the new claim then refuses a replay. The test moves the claim's `expiresAt` ten minutes into the past through better-auth's own `adapter.updateMany`.

Turning two-factor on with a session and the same code a second time is refused. A wrong code sent twice locks the account at `maxFailedAttempts: 2`. A guard without `twoFactor` fails at start, and so does one with verification values only in secondary storage. One with `secondaryStorage` and `storeInDatabase: true` starts.

Races of eight sign-ins with one code at once:

- On node:sqlite, exactly one signs in.
- On Postgres, with a pool of one connection, exactly one signs in and the `session` table gains one row. The single connection serves the requests' queries in turn, so every request reads before any request writes, which is the order that breaks a find-then-create.
- On Postgres, after the code's claim expired, under `disableCleanup`, the same holds.

Mutations were run in memory with `mutate.mjs` of the write-test skill (coding 1.8.48), on Node 26.14.0, through `npx nx run authentication:test`:

| Mutation                                                 | Verdict |
| -------------------------------------------------------- | ------- |
| the cookie name `two-factor`                             | CAUGHT  |
| the claim not checked                                    | CAUGHT  |
| the session's user not used                              | CAUGHT  |
| no release after a failed verify                         | CAUGHT  |
| the claim expiring in the past                           | CAUGHT  |
| the key without the code                                 | CAUGHT  |
| the refusal as `INVALID_TWO_FACTOR_COOKIE`               | CAUGHT  |
| no start check of `twoFactor`                            | CAUGHT  |
| no start check of secondary storage                      | CAUGHT  |
| the storage check refusing `storeInDatabase: true` too   | CAUGHT  |
| find, then create, instead of `reserveVerificationValue` | CAUGHT  |
| no delete of an expired row                              | CAUGHT  |
| the delete without its `expiresAt < now` condition       | CAUGHT  |
| no retry after the delete                                | CAUGHT  |

The guard's atomicity rests on better-auth's `reserveVerificationValue` and its primary key, which every real database enforces.
