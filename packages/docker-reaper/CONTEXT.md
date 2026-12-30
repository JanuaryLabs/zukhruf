# Docker reaper

What a process creates on a Docker engine goes when the process ends.

## Language

**Owner**:
A process with a lease on the engine. What it creates belongs to it.
_Avoid_: run, session

**Reaper**:
A container that removes what an ended owner left and the kernel does not end.
_Avoid_: garbage collector, sweeper

**Guard**:
A process on the host that removes the containers of a start that ended before the reaper worked. It ends when the reaper answers.
_Avoid_: watchdog, monitor

**Orphan**:
An object whose owner has no living lease any more. After a restart of the engine the lease of a dead owner can still run.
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
