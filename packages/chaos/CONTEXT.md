# Chaos

Faults in the bytes of a real TCP connection, between a client of a test and a real server. A proxy forwards each connection to the real server, and toxics on it change what passes. The package owns the forward and the faults. The server that listens comes from `@zukhruf/net`.

## Language

**Proxy**:
The handler of a `Server` of `@zukhruf/net` that connects each accepted socket to its upstream and forwards the bytes in both directions, through its toxics. Toxiproxy's proxy, without the listen.
_Avoid_: Hop, relay, tcp proxy (the names of the copies)

**Upstream**:
The real server that a proxy forwards to: a host and a port. Toxiproxy's `upstream`.
_Avoid_: Target, backend

**Stream**:
One direction of a connection through a proxy. `upstream` is from the client to the server, `downstream` is from the server to the client. Toxiproxy's `stream`.
_Avoid_: Direction (in the API), side

**Toxic**:
A fault that acts on one stream of each connection of a proxy: it reads the chunks of the stream and writes the chunks that reach the other side, none when it drops them. Toxiproxy's toxic.
_Avoid_: Fault (for the object), filter, middleware

**ToxicStub**:
What a toxic gets for one stream of one connection: the clock of the proxy, the write of a chunk to the other side, a signal that aborts at the removal of the toxic, at the disposal of the proxy, and when both sockets of the connection have closed, and the reset and the close of the connection. Toxiproxy's `ToxicStub`, whose `Interrupt` the signal is.
_Avoid_: Link (Toxiproxy's `ToxicLink` is the chain of the stubs of one stream), context, connection (for the object that a toxic gets)

**Partition**:
A network that stops with no reset and no close: no byte passes in either direction, and the proxy closes no socket. `Timeout` with `timeout: 0` on both streams. A close of a peer still goes through.
_Avoid_: Disconnect, drop (for the whole state)

**Stall**:
A stream that stops after a count of bytes and keeps its connection open. `StallAfter`; our own term, since Toxiproxy's `limit_data` closes the connection.
_Avoid_: Limit, freeze

**Vanish**:
A side of a connection that is gone with no word: while the toxic is in place, no byte, no end and no reset (ECONNRESET) of it reaches the other side, as a gateway for a machine that stopped; any other error of its socket ends the connection. At the removal of the toxic, a held end or reset reaches the other side, and the dropped bytes stay dropped. `Vanish`; our own term (mutex ADR 0035). Toxiproxy gets the same with a `timeout` of 0 and then a `slow_close` on the same stream, for as long as the delay of the `slow_close` (probed on 2026-12-13 against Toxiproxy 2.13.0).
_Avoid_: Partition (it forwards the close), disappear
