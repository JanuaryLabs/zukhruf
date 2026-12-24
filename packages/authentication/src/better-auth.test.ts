import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  type BetterAuthOptions,
  type SecondaryStorage,
  betterAuth,
} from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import {
  type TwoFactorOptions,
  twoFactor,
} from 'better-auth/plugins/two-factor';
import type pg from 'pg';

import { open } from '@zukhruf/sqlite-open';
import { Postgres } from '@zukhruf/testing/postgres';

import { totpReplayGuard } from './better-auth.ts';

const origin = 'http://localhost:3000';
const credentials = { email: 'ada@example.com', password: 'a-long-password' };
// The time step of better-auth's TOTP, in milliseconds (its default 30 s).
const period = 30_000;

// A real better-auth on its own database (node:sqlite, or a Postgres pool for
// requests that run at the same time), migrated by better-auth's own
// getMigrations. The memory adapter does not enforce a primary key, so it
// cannot hold a claim.
async function migratedAuth(
  database: DatabaseSync | pg.Pool,
  twoFactorOptions: TwoFactorOptions,
  verification: BetterAuthOptions['verification'] = {},
) {
  const options = {
    baseURL: origin,
    secret: 'a-test-secret-that-is-long-enough-for-better-auth',
    database,
    verification,
    emailAndPassword: { enabled: true },
    plugins: [twoFactor(twoFactorOptions), totpReplayGuard()],
    logger: { disabled: true },
    telemetry: { enabled: false },
  };
  const { runMigrations } = await getMigrations(options);
  await runMigrations();
  return betterAuth(options);
}

type Auth = Awaited<ReturnType<typeof migratedAuth>>;

// What a browser sends back: the name=value of each Set-Cookie.
function setCookies(response: { headers: Headers }): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
}

function post(auth: Auth, path: string, body: object, cookie = '') {
  return auth.handler(
    new Request(`${origin}/api/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie },
      body: JSON.stringify(body),
    }),
  );
}

// The secret of the otpauth:// URI, as an authenticator app reads it: the
// RFC 4648 base32 of better-auth's secret.
function base32Secret(totpURI: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const encoded = new URL(totpURI).searchParams.get('secret') ?? '';
  const bits = encoded.replaceAll(/[A-Z2-7]/g, (char) =>
    alphabet.indexOf(char).toString(2).padStart(5, '0'),
  );
  const bytes = bits.match(/.{8}/g) ?? [];
  return String.fromCharCode(...bytes.map((byte) => Number.parseInt(byte, 2)));
}

// Signs a user up and turns two-factor on, as the app's setup page does.
// Returns the TOTP secret and the cookie of the signed-up session.
async function signUpWithTotp(auth: Auth) {
  const signUp = await post(auth, '/sign-up/email', {
    ...credentials,
    name: 'Ada',
  });
  const session = setCookies(signUp);
  const enable = await auth.api.enableTwoFactor({
    body: { password: credentials.password },
    headers: new Headers({ cookie: session }),
    returnHeaders: true,
  });
  assert.ok('totpURI' in enable.response);
  return {
    secret: base32Secret(enable.response.totpURI),
    session: setCookies(enable) || session,
  };
}

// The code of the authenticator app now, from better-auth itself.
async function currentCode(auth: Auth, secret: string): Promise<string> {
  return (await auth.api.generateTOTP({ body: { secret } })).code;
}

// The RFC 4226 code of one time step, as an authenticator app computes it.
function hotp(secret: string, step: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', secret).update(message).digest();
  const offset = (digest.at(-1) ?? 0) & 0xf;
  const binary = digest.readUInt32BE(offset) & 0x7f_ff_ff_ff;
  return (binary % 1_000_000).toString().padStart(6, '0');
}

// A six-digit code that no step around now gives, so better-auth refuses it.
function wrongCode(secret: string): string {
  const now = Math.floor(Date.now() / period);
  const near = [-1, 0, 1, 2].map((offset) => hotp(secret, now + offset));
  return (
    ['000000', '111111', '222222', '333333', '444444'].find(
      (code) => !near.includes(code),
    ) ?? ''
  );
}

// A password sign-in of a user with two-factor on: the pending challenge.
async function challenge(auth: Auth): Promise<string> {
  const signIn = await post(auth, '/sign-in/email', credentials);
  assert.match(await signIn.text(), /"twoFactorRedirect":true/);
  return setCookies(signIn);
}

function verify(auth: Auth, cookie: string, code: string) {
  return post(auth, '/two-factor/verify-totp', { code }, cookie);
}

test('a code that signed in once is refused on a second sign-in inside its window, with the answer of a wrong code and no session', async () => {
  // Arrange
  using database = open(':memory:');
  const auth = await migratedAuth(database, { skipVerificationOnEnable: true });
  const { secret } = await signUpWithTotp(auth);
  const code = await currentCode(auth, secret);
  const first = await verify(auth, await challenge(auth), code);
  const wrong = await verify(auth, await challenge(auth), wrongCode(secret));

  // Act
  const replay = await verify(auth, await challenge(auth), code);

  // Assert
  assert.equal(first.status, 200);
  assert.match(setCookies(first), /session_token=/);
  assert.equal(replay.status, 401);
  assert.deepEqual(await replay.json(), await wrong.json());
  assert.doesNotMatch(setCookies(replay), /session_token=/);
});

test('a code that turned two-factor on with a session is refused when the session sends it again', async () => {
  // Arrange
  using database = open(':memory:');
  const auth = await migratedAuth(database, {});
  const { secret, session } = await signUpWithTotp(auth);
  const code = await currentCode(auth, secret);
  const enabled = await verify(auth, session, code);

  // Act
  const replay = await verify(auth, setCookies(enabled), code);

  // Assert
  assert.equal(enabled.status, 200);
  assert.equal(replay.status, 401);
  assert.deepEqual(await replay.json(), {
    code: 'INVALID_CODE',
    message: 'Invalid code',
  });
});

test('the code of the next time step signs in after a used one', async () => {
  // Arrange
  using database = open(':memory:');
  const auth = await migratedAuth(database, { skipVerificationOnEnable: true });
  const { secret } = await signUpWithTotp(auth);
  const used = await currentCode(auth, secret);
  const first = await verify(auth, await challenge(auth), used);
  const next = hotp(secret, Math.floor(Date.now() / period) + 1);

  // Act
  const response = await verify(auth, await challenge(auth), next);

  // Assert
  assert.equal(first.status, 200);
  assert.notEqual(next, used);
  assert.equal(response.status, 200);
  assert.match(setCookies(response), /session_token=/);
});

test('a wrong code sent twice counts twice toward the account lockout', async () => {
  // Arrange
  using database = open(':memory:');
  const auth = await migratedAuth(database, {
    skipVerificationOnEnable: true,
    accountLockout: { maxFailedAttempts: 2 },
  });
  const { secret } = await signUpWithTotp(auth);
  const wrong = wrongCode(secret);
  const pending = await challenge(auth);
  const first = await verify(auth, pending, wrong);
  const second = await verify(auth, pending, wrong);

  // Act
  const right = await verify(auth, pending, await currentCode(auth, secret));

  // Assert
  assert.deepEqual([first.status, second.status], [401, 401]);
  assert.equal(right.status, 429);
  assert.partialDeepStrictEqual(await right.json(), {
    code: 'ACCOUNT_TEMPORARILY_LOCKED',
  });
});

test('eight sign-ins that send one code at the same time: one signs in, the other seven are refused', async () => {
  // Arrange
  using database = open(':memory:');
  const auth = await migratedAuth(database, { skipVerificationOnEnable: true });
  const { secret } = await signUpWithTotp(auth);
  const code = await currentCode(auth, secret);
  const pending = [];
  for (let index = 0; index < 8; index += 1)
    pending.push(await challenge(auth));

  // Act
  const responses = await Promise.all(
    pending.map((cookie) => verify(auth, cookie, code)),
  );

  // Assert
  assert.deepEqual(
    responses.map((response) => response.status).sort((a, b) => a - b),
    [200, 401, 401, 401, 401, 401, 401, 401],
  );
});

// Moves every claim of the guard ten minutes into the past, through
// better-auth's own adapter, as if the code's window had passed. Platform
// setup: better-auth reads the real Date.now() and no operation moves it.
async function expireClaims(auth: Auth): Promise<void> {
  const { adapter } = await auth.$context;
  await adapter.updateMany({
    model: 'verification',
    where: [
      {
        field: 'identifier',
        operator: 'starts_with',
        value: 'totp-replay-guard-',
      },
    ],
    update: { expiresAt: new Date(Date.now() - 10 * 60_000) },
  });
}

// The sessions in better-auth's session table.
async function sessionCount(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    'SELECT count(*) AS count FROM session',
  );
  return Number(rows[0]?.count);
}

test('on Postgres, eight sign-ins that send one code at the same time create one session', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  // One connection: the queries of the eight requests take turns, so each
  // request's read of the claim comes before any request's write of it.
  const pool = database.pool({ max: 1 });
  const auth = await migratedAuth(pool, { skipVerificationOnEnable: true });
  const { secret } = await signUpWithTotp(auth);
  const code = await currentCode(auth, secret);
  const pending = [];
  for (let index = 0; index < 8; index += 1)
    pending.push(await challenge(auth));
  const before = await sessionCount(pool);

  // Act
  const responses = await Promise.all(
    pending.map((cookie) => verify(auth, cookie, code)),
  );

  // Assert
  assert.deepEqual(
    responses.map((response) => response.status).sort((a, b) => a - b),
    [200, 401, 401, 401, 401, 401, 401, 401],
  );
  assert.equal((await sessionCount(pool)) - before, 1);
});

test('on Postgres, eight sign-ins that send a code whose claim expired, at the same time, create one session, also when better-auth keeps expired rows', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ max: 1 });
  const auth = await migratedAuth(
    pool,
    { skipVerificationOnEnable: true },
    { disableCleanup: true },
  );
  const { secret } = await signUpWithTotp(auth);
  const code = await currentCode(auth, secret);
  const first = await verify(auth, await challenge(auth), code);
  await expireClaims(auth);
  const pending = [];
  for (let index = 0; index < 8; index += 1)
    pending.push(await challenge(auth));
  const before = await sessionCount(pool);

  // Act
  const responses = await Promise.all(
    pending.map((cookie) => verify(auth, cookie, code)),
  );

  // Assert
  assert.equal(first.status, 200);
  assert.deepEqual(
    responses.map((response) => response.status).sort((a, b) => a - b),
    [200, 401, 401, 401, 401, 401, 401, 401],
  );
  assert.equal((await sessionCount(pool)) - before, 1);
});

test('a claim past its expiry no longer refuses its code, and the new claim refuses a replay, also when better-auth keeps expired rows', async () => {
  // Arrange
  using database = open(':memory:');
  const auth = await migratedAuth(
    database,
    { skipVerificationOnEnable: true },
    { disableCleanup: true },
  );
  const { secret } = await signUpWithTotp(auth);
  const code = await currentCode(auth, secret);
  const first = await verify(auth, await challenge(auth), code);
  await expireClaims(auth);

  // Act
  const again = await verify(auth, await challenge(auth), code);
  const replay = await verify(auth, await challenge(auth), code);

  // Assert
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  assert.equal(replay.status, 401);
});

test('the guard without the twoFactor plugin fails when better-auth starts', async () => {
  // Arrange
  using database = open(':memory:');
  const auth = betterAuth({
    baseURL: origin,
    secret: 'a-test-secret-that-is-long-enough-for-better-auth',
    database,
    plugins: [totpReplayGuard()],
    logger: { disabled: true },
    telemetry: { enabled: false },
  });

  // Act and Assert
  await assert.rejects(auth.$context, {
    message: 'totpReplayGuard needs the twoFactor plugin of better-auth',
  });
});

// better-auth's secondary storage on a Map, as a host gives Redis.
function memoryStorage(): SecondaryStorage {
  const store = new Map<string, string>();
  return {
    get: (key) => store.get(key) ?? null,
    getAndDelete: (key) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    },
    increment: (key) => {
      const count = Number(store.get(key) ?? 0) + 1;
      store.set(key, String(count));
      return count;
    },
    set: (key, value) => {
      store.set(key, value);
    },
    delete: (key) => {
      store.delete(key);
    },
  };
}

test('the guard with verification values only in secondary storage fails when better-auth starts', async () => {
  // Arrange
  using database = open(':memory:');
  const auth = betterAuth({
    baseURL: origin,
    secret: 'a-test-secret-that-is-long-enough-for-better-auth',
    database,
    secondaryStorage: memoryStorage(),
    plugins: [twoFactor(), totpReplayGuard()],
    logger: { disabled: true },
    telemetry: { enabled: false },
  });

  // Act and Assert
  await assert.rejects(auth.$context, {
    message:
      'totpReplayGuard needs verification values in the database: set verification.storeInDatabase to true with secondaryStorage',
  });
});

test('the guard with secondary storage and verification values also in the database starts', async () => {
  // Arrange
  using database = open(':memory:');
  const auth = betterAuth({
    baseURL: origin,
    secret: 'a-test-secret-that-is-long-enough-for-better-auth',
    database,
    secondaryStorage: memoryStorage(),
    verification: { storeInDatabase: true },
    plugins: [twoFactor(), totpReplayGuard()],
    logger: { disabled: true },
    telemetry: { enabled: false },
  });

  // Act
  const context = await auth.$context;

  // Assert
  assert.ok(context.hasPlugin('totp-replay-guard'));
});
