import { type EvlogPlugin, enricherPlugin } from 'evlog';

// evlog runs no plugin on a bare log.info() event, so these fields reach only
// request events and withWideEvent() events until evlog fixes it (#9041,
// ADR 0009).
export function eventFields(
  fields: Readonly<Record<string, string>>,
): EvlogPlugin {
  return enricherPlugin('event-fields', ({ event }) => {
    Object.assign(event, fields);
  });
}
