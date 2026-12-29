import { type EnrichContext, type EvlogConfig, enricherPlugin } from 'evlog';
import { createDefaultEnrichers } from 'evlog/enrichers';
import { getRedactConfig, isPlainObject, redactEvent } from 'evlog/toolkit';

import { errorFieldsPlugin } from './error-fields.ts';
import { levelFromStatusPlugin } from './level-from-status.ts';
import { serverRedaction } from './redaction.ts';

const enrich = createDefaultEnrichers();

// evlog 2.41.0 redacts an event before it enriches it (middleware-*.mjs
// runEnrichAndDrain), and the default enrichers copy request headers as sent.
async function enrichRedacted(context: EnrichContext): Promise<void> {
  const { event } = context;
  const before = { ...event };
  await enrich(context);
  const config = getRedactConfig();
  if (config === undefined) return;
  const added = Object.fromEntries(
    Object.entries(event).filter(([key, value]) => value !== before[key]),
  );
  const redacted = redactEvent(added, config);
  // evlog's ipv4 masker takes a browser version (120.0.0.0) for an address, so
  // the fields parsed from the header stay as they are.
  if (isPlainObject(event.userAgent) && isPlainObject(redacted.userAgent)) {
    redacted.userAgent = { ...event.userAgent, raw: redacted.userAgent.raw };
  }
  Object.assign(event, redacted);
}

// The enrichers are a plugin, not the enrich option, because toLoggerConfig()
// keeps plugins and drops enrich (define-*.mjs:93-112, ADR 0007).
export function serverPreset(): EvlogConfig {
  return {
    redact: serverRedaction(),
    plugins: [
      levelFromStatusPlugin,
      enricherPlugin('default-enrichers', enrichRedacted),
      errorFieldsPlugin,
    ],
  };
}
