# Compose stack

An app's own Compose files, run as a throwaway stack that can only be used from outside.

## Language

**Stack**:
One start of an app's Compose files, with its own network and volumes. It ends with its disposal or with its owner.
_Avoid_: environment (that is the variables of a process), fixture

**Project**:
The Compose project of a stack: the name that Docker Compose puts on each of its objects, `<name>-<8 hex digits>`.
_Avoid_: stack name

**Published port**:
A container port under `ports` of a service, as the Compose Specification defines it. In a stack it means "reachable from outside" and opens no port on the engine's host.
_Avoid_: exposed port (`expose` documents a port and publishes nothing)

**Ingress**:
The proxy of a stack, the only way in. It passes a request only to a published port.
_Avoid_: gateway, load balancer

**Joined container**:
A container outside the stack that the caller puts on the stack's network under a name. The stack never starts, stops or removes it.
_Avoid_: external service, shared server (what it is, is the caller's knowledge)

**Owner**:
The `DockerOwner` of `@zukhruf/docker-reaper`. What a stack creates belongs to it.
_Avoid_: run, session

**Kept image**:
The one image of a built service that stays on the engine after the process, for its layers only. A build of the same name and service that gives other layers replaces it, and no stack runs it.
_Avoid_: cache image (the cache is BuildKit's), shared image
