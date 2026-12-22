# Docker lease

A container on a Docker engine that lives exactly as long as the process that owns it.

## Language

**Lease**:
A running container that the engine removes when its owner ends or gives it up.
_Avoid_: claim, session, presence

**Owner**:
The process that holds the connection of a lease. An owner whose connection was cut is not the owner any more.
_Avoid_: holder, client

**Named lease**:
A lease that has a name of the caller. The engine gives a name to one container at a time, so a name has one owner at a time.
_Avoid_: lock

**Dead owner**:
The owner of a lease that runs and that nothing holds any more: it ended, or its connection was cut, and the engine forgot it at a restart. The next process that wants the name removes the lease.
_Avoid_: stale lease, expired lease

**Abandon**:
To give a lease up by closing its connection, with no wait for the engine. The disposal gives it up too, and waits.
_Avoid_: orphan, detach

**Loss**:
The end of a lease before its owner gave it up, for example at a stop or a restart of the engine.
_Avoid_: expiry

**Keep-alive byte**:
The byte that a lease writes to its owner each 15 seconds, so that the engine's host notices an owner whose machine vanished.
_Avoid_: heartbeat
