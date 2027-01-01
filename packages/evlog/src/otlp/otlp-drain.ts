import type { DrainContext, WideEvent } from 'evlog';
import {
  type OTLPConfig,
  createOTLPDrain as createEvlogOTLPDrain,
} from 'evlog/otlp';
import type { DrainFn } from 'evlog/toolkit';

// A bare log.info() event has a message or a name, and no request. Copied in
// google-cloud/cloud-logging-drain.ts (docs/copied-code.md).
function summaryOfBareEvent(event: WideEvent): string {
  if (typeof event.message === 'string') return event.message;
  return typeof event.event === 'string' ? event.event : event.service;
}

// evlog 2.41.0 takes the text of a record with no request from the service of
// its event, and has no option for it (adapters/otlp.mjs:288, ADR 0006). So the
// text leaves as the service, and serviceName names the service instead.
function withText(contexts: DrainContext | DrainContext[]): DrainContext[] {
  return [contexts].flat().map(({ event, ...context }) => ({
    ...context,
    event: { ...event, service: summaryOfBareEvent(event) },
  }));
}

export function createOTLPDrain(
  config: Partial<OTLPConfig> & { serviceName: string },
): DrainFn {
  const drain = createEvlogOTLPDrain(config);
  return Object.assign(
    (contexts: DrainContext | DrainContext[]) => drain(withText(contexts)),
    {
      // RemoteSink sees a refused batch only through raw.
      raw: (contexts: DrainContext | DrainContext[]) =>
        drain.raw(withText(contexts)),
    },
  );
}
