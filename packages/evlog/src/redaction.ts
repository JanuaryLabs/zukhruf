import type { RedactConfig } from 'evlog';

// Listing builtins replaces evlog's defaults (audit-*.mjs resolveRedactConfig),
// so the defaults are named beside the three that evlog leaves off.
// The patterns run fresh for each call: evlog clones only its own maskers.
export function serverRedaction(): RedactConfig {
  return {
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
    paths: [
      'authorization',
      'cookie',
      'set-cookie',
      'apiKey',
      'connectionString',
      'databaseUrl',
      'pwd',
      'api_key',
      '*_api_key',
    ],
    patterns: [
      /\b[A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY)=\S+/g,
      /\b(?:password|passwd|pwd|secret|token|api[_-]?key|client[_-]?secret)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      /--password\s+(?:"[^"]*"|'[^']*'|\S+)/gi,
      // A header line is masked to its end: a credential can follow a scheme
      // (Basic), and a cookie line holds several pairs.
      /\b(?:authorization|(?:set-)?cookie):[^\r\n]*/gi,
      /[?&](?:access_token|api_key|key|password|secret|token)=[^&\s]+/gi,
    ],
  };
}
