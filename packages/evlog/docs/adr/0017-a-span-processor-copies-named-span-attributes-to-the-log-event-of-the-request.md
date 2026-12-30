# A span processor copies named span attributes to the log event of the request

Status: Accepted 2026-12-30 (semantic-layer backlog #12019).

Decision-makers: Ezz, on the way ("can we not use something like context propagation (evlog async context)", 2026-12-30); the semantic-layer session of 2026-12-30 on the shape, from a probe.

A fact can be known only inside a request. For an MCP server it is the conversation, which the MCP SDK reads from the message after the request started. OpenTelemetry's context carries it inwards, to each span that starts there. The wide event of the request is made outside that context, so it does not get the fact, and an issue of an error tracker names no conversation.

evlog has a context of its own: `getLogger()` of `evlog/hono` gives the logger of the running request at any depth. A span processor runs at the start of each span, where both contexts are active.

## Decision

`logSpanAttributes(names)` of `@zukhruf/evlog/opentelemetry` is a span processor. At the start of a span it copies the named attributes that the span has to the logger of the request.

- The host names the attributes. A span can hold what must not go to the logs, such as the arguments of a call.
- Outside a request `getLogger()` gives nothing, and the processor does nothing.
- This is an early extraction. The Rule of Three asks for three places, and one host needs it today.

## Considered Options

- **Set the field in each handler.** Not selected. It is the scattered code that this replaces.
- **Copy each attribute.** Not selected. It would put query texts and arguments on the event.
- **Read the attributes at the end of the request.** Not selected. A span that ended is not reachable from the event.

## Confirmation

- `src/opentelemetry/log-span-attributes.test.ts`: two requests that run at once each get the conversation of their own span, an attribute that is not named stays off the event, and a span with no request is ignored.
