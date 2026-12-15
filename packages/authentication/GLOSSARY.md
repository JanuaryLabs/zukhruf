# Authentication

The two edges of an app where it learns who sent a request: the Hono server and the React Router browser app. better-auth owns the sign-in; this package reads its result, and one better-auth plugin accepts each TOTP code once. The words below have one meaning each in its documents.

## Language

**Session**:
What better-auth's `getSession` gives for a signed-in request: `{ user, session }`, with the app's own user fields. Its type comes from the app's better-auth instance.
_Avoid_: Identity, subject, principal, auth user

**Session source**:
The better-auth instance on the server, seen only through `api.getSession`.
_Avoid_: Auth, auth server, provider

**Session client**:
The better-auth client in the browser, seen only through `getSession`.
_Avoid_: Auth client, SDK

**Resolve**:
To read the session of a request and keep it, or `null`, on the context. Resolving never refuses.
_Avoid_: Verify, load, authenticate

**Require**:
To refuse a request whose session is missing or does not meet a requirement.
_Avoid_: Protect, guard, authorize

**Two-factor**:
better-auth's second factor: a code from an authenticator app, or a backup code. A user has turned it on when `user.twoFactorEnabled` is true.
_Avoid_: 2FA, MFA, step-up, second step

**Refusal**:
The error that a requirement throws: `UnauthenticatedError` or `TwoFactorRequiredError`.
_Avoid_: Rejection, denial

**Return path**:
The path and query of the page that a visitor asked for before sign-in. It travels in the `redirectTo` query parameter.
_Avoid_: Callback URL, return URL, next, from

**Auth page**:
A page that a return path must never name, because it would send the visitor back to sign in: the sign-in page and the two-factor setup page.
_Avoid_: Auth surface, login route

**Unavailable**:
The state in which the browser could not read the session at all: the network failed or better-auth answered with an error. It is not "signed out".
_Avoid_: Offline, logged out, expired

**Abort**:
The outcome of a session read that React Router stopped through the loader's `request.signal`, because the visitor navigated away. An abort is neither "no session" nor unavailable: `requireSession` throws it as it is, and React Router ignores it (#4745, [ADR 0006](./docs/adr/0006-a-failed-session-read-is-authentication-unavailable-never-signed-out.md)).
_Avoid_: Timeout, failure (an abort is not a failed read)

**Used code**:
A TOTP code that better-auth accepted for a user, inside the window in which better-auth would accept it again: the time step of the code and one step on each side (RFC 6238 §5.2 and §6). `totpReplayGuard` refuses a used code.
_Avoid_: Spent code, burned code, consumed code

**Replay**:
A second verification of a used code for the same user. RFC 6238 §5.2: "the verifier MUST NOT accept the second attempt of the same OTP after the successful validation has been issued for the first OTP".
_Avoid_: Reuse, double use, resend

**Claim**:
The row in better-auth's `verification` table that marks a code as used, made with better-auth's `reserveVerificationValue` before the code is checked: the first request creates it, and every other request for the same user and code finds it taken. A claim lasts until no step of the window can accept the code.
_Avoid_: Lock, tombstone, mark, record
