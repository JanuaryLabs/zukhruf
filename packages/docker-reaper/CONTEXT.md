# Docker reaper

What a process creates on a Docker engine goes when the process ends.

## Language

**Owner**:
A process with a lease on the engine. What it creates belongs to it.
_Avoid_: run, session

**Reaper**:
A container that removes what an ended owner left and the kernel does not end.
_Avoid_: garbage collector, sweeper

**Orphan**:
An object whose owner has no lease any more.
_Avoid_: leak

**Undo step**:
What a reaper does when the owner ended before it undid its own change: it runs a command in a container, or removes a folder of the engine's host. It is recorded on the engine before the change.
_Avoid_: record, finalizer

**Shared container**:
A container that many owners use at the same time.
_Avoid_: server, reused container

**Keeper**:
A small container that a shared container depends on. Its end ends the shared container.
_Avoid_: watcher, sidecar

**Idle time**:
The time since the last user of a shared container ended.
_Avoid_: TTL, age
