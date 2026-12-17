import { type EvlogConfig, enricherPlugin } from 'evlog';
import { createDefaultEnrichers } from 'evlog/enrichers';

import { levelFromStatusPlugin } from './level-from-status.ts';
import { nodeErrorKeysPlugin } from './node-error-keys.ts';
import { serverRedaction } from './redaction.ts';

// The enrichers are a plugin, not the enrich option, because toLoggerConfig()
// keeps plugins and drops enrich (define-*.mjs:93-112, ADR 0007).
export function serverPreset(): EvlogConfig {
  return {
    redact: serverRedaction(),
    plugins: [
      levelFromStatusPlugin,
      enricherPlugin('default-enrichers', createDefaultEnrichers()),
      nodeErrorKeysPlugin,
    ],
  };
}
