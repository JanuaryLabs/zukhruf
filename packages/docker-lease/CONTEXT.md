# Docker lease

A container on a Docker engine that lives exactly as long as the process that owns it.

## Language

**Lease**:
A running container that the engine removes when its owner ends or disposes it.
_Avoid_: claim, session, presence

**Owner**:
The process that holds the connection of a lease.
_Avoid_: holder, client

**Named lease**:
A lease that has a name of the caller. The engine gives a name to one container at a time, so a name has one owner at a time.
_Avoid_: lock

**Loss**:
The end of a lease before its owner disposed it, for example at a stop of the engine.
_Avoid_: expiry

**Keep-alive byte**:
The byte that a lease writes to its owner each 15 seconds, so that the engine's host notices an owner whose machine vanished.
_Avoid_: heartbeat
