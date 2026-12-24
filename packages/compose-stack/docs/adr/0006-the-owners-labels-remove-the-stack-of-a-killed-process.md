# The owner's labels remove the stack of a killed process

Status: Proposed 2026-12-24 (backlog #6585, #9883).

Decision-makers: the zukhruf session of 2026-12-24. The [README of `@zukhruf/docker-reaper`](../../../docker-reaper/README.md) names Docker Compose as a tool that takes its labels.

A killed process does not run its disposal. Its stack must go without a later run.

## Decision

1. The caller gives a `DockerOwner` and no separate client. The stack runs on the engine of the owner, `owner.docker`, so the two cannot be on different engines. Each start waits for `labels()` and puts the labels on each service, network and volume, and on each image that it builds. No object exists before its reaper answered.
2. The package has no reaper, no record of its own and no sweep.

## Considered Options

- **The labels as plain data from the caller.** A caller could pass none, and a killed stack would stay.
- **An owner that the stack makes itself.** A process that also starts containers would have two.

## Consequences

- `DockerOwner` must give its client as `docker`. It keeps it private today.
- #9883 comes first: a reaper removes the network of a killed stack only when no other container is on it, and a joined container is. Until the reaper disconnects it, that network stays while another process uses the container.

## Confirmation

Measured in semantic-layer on 2026-12-24 with 0.8.733: after a kill, the containers and volumes went, and the network stayed until the other user of the shared server ended.
