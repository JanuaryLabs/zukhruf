# The fields on every event live on LogSinks

Superseded on 2026-12-17 (#6717) by [ADR 0009](./0009-each-sink-is-its-own-drain-plugin-and-the-fields-of-every-event-are-their-own-plugin.md): the fields on every event are the plugin `eventFields()`, not an option of `LogSinks`. No sink adds them to a bare event.

Status: Accepted 2026-12-17 (backlog #6717).

Decision-makers: Ezz ("On LogSinks", 2026-12-17); the zukhruf session of 2026-12-17 found the flaw while it planned unit 2.

ADR 0006 gave the fields on every event two homes: `serverPreset({ fields })` added them in an enricher, and `LogSinks` added them to each event that it delivers. But `LogSinks` had no `fields` option, and it cannot read them from the preset: evlog gives a plugin only the 5 `env` fields at setup (`PluginSetupContext`, `audit-*.d.mts:1-3`). An app had to give the same fields twice, and the two copies could differ, or a bare `log.info()` event never got them.

## Decision

`new LogSinks({ fields, file, remote })` takes the fields. `sinks.plugins()` holds the `fields` enricher, for request events and `withWideEvent()` events, and `LogSinks` adds the fields to each event that it delivers, bare events included. `serverPreset()` takes no options. The fields exist in one place.

When evlog can put fields on every event itself (ADR 0006, backlog #9041), `LogSinks` gives them to evlog, and the option stays.

## Considered Options

- **On both `serverPreset()` and `LogSinks`.** The app keeps two copies equal by hand.
- **On `serverPreset()` only.** A bare event never gets the fields until evlog fixes the gap.

## Consequences

- An app with no sink sees the fields only on request events and `withWideEvent()` events, in evlog's console output.

## Confirmation

- evlog 2.40.1 `dist/audit-*.d.mts:1-3` (`PluginSetupContext` holds only `env`) and `dist/audit-*.mjs:769-780` (`env` keeps 5 fields).
