import type { RedactConfig } from 'evlog';

// The value after a secret's key: a quoted one, whole; then the quoted one of
// JSON inside a JSON string (\"x\"), which ends at a quote with as many
// backslashes as its opening one.
const QUOTED = String.raw`"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|(?<escape>\\+)"[\s\S]*?(?<!\\)\k<escape>"`;

const ENV_LINE = String.raw`\b[A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY)=(?:${QUOTED}|\S+)`;
// No boundary is asked before the key, so db_password and accessToken match. A
// [\w-]* prefix would match them too, but in quadratic time on a long word.
const KEY_AND_VALUE = String.raw`(?:password|passwd|pwd|passphrase|secret|token|(?:api|access|account|private)[_-]?key)(?:\\*["'])?\s*[:=]\s*(?:${QUOTED}|[^\s,;]+)`;
const PASSWORD_FLAG = String.raw`--password\s+(?:${QUOTED}|\S+)`;

// evlog 2.41.0 writes an event with JSON.stringify, which throws on a bigint:
// the request then answers 500 and no sink gets its event.
function writeBigintsAsText(node: object, seen = new Set<object>()): void {
  if (seen.has(node) || ArrayBuffer.isView(node)) return;
  seen.add(node);
  for (const key of Object.keys(node)) {
    const value: unknown = Reflect.get(node, key);
    if (typeof value === 'bigint') {
      Reflect.set(node, key, value.toString());
    } else if (typeof value === 'object' && value !== null) {
      writeBigintsAsText(value, seen);
    }
  }
}

// Listing builtins replaces evlog's defaults (audit-*.mjs resolveRedactConfig),
// so the defaults are named beside the three that evlog leaves off.
// The patterns run fresh for each call: evlog clones only its own maskers.
export function serverRedaction(): RedactConfig {
  return {
    transform: (event) => {
      writeBigintsAsText(event);
    },
    builtins: [
      'bearer',
      'iban',
      'creditCard',
      'email',
      'ipv4',
      'phone',
      'jwt',
      'secrets',
      'urlPassword',
      'privateKey',
      'apiKeys',
    ],
    // evlog 2.41.0 matches a name with no * in any letter case, but a glob only
    // in the case it is written in (utils.mjs globToRegExp).
    paths: [
      'authorization',
      'cookie',
      'set-cookie',
      'apiKey',
      'connectionString',
      'databaseUrl',
      'pwd',
      'api_key',
      'api-key',
      'x-api-key',
      '*-api-key',
      '*_api_key',
      '*_API_KEY',
      '*ApiKey',
      'privateKey',
      'private_key',
      'accessKey',
      '*AccessKey',
      '*_ACCESS_KEY',
      'secretKey',
      'accountKey',
      'credentials',
      'passphrase',
      'sessionId',
      'session_id',
      'otp',
      'dsn',
      'database_url',
      'connection_string',
      'proxy-authorization',
    ],
    patterns: [
      // Before KEY_AND_VALUE, which masks the parameters after the secret too.
      /[?&](?:access_token|api_key|key|password|secret|token|sig|(?:x-(?:amz|goog)-)?signature)=[^&\s]+/gi,
      new RegExp(ENV_LINE, 'g'),
      new RegExp(KEY_AND_VALUE, 'gi'),
      new RegExp(PASSWORD_FLAG, 'gi'),
      // A header line is masked to its end: a credential can follow a scheme
      // (Basic), and a cookie line holds several pairs.
      /\b(?:authorization|(?:set-)?cookie):[^\r\n]*/gi,
    ],
  };
}
