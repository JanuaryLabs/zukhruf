# The owner's labels remove the stack of a killed process

Tests changed on 2026-12-29 (#11961): the tests of a `SIGKILL` during the build, while a service gets ready, and with a joined container are deleted. "a SIGKILL of the process leaves only the kept image of each built service" stays.

Changed on 2026-12-24 (#10164) by the status of [ADR 0007](./0007-the-images-of-a-stack-are-built-once-in-each-process-under-a-tag-of-its-own.md): the engine keeps one image of each built service, the kept image, which has no label of the owner and stays. Each image that a stack runs still has the labels and goes.

Changed on 2026-12-25 (#10012): a refused create can leave a container until the owner ends. `docker compose create` makes the containers at the same time. When the engine refuses one, the CLI ends at once, the start runs `down`, and the engine still finishes a create that it already had. Proven with a proxy that held the create of the ingress for 2.5 s: `down` saw nothing, the container was there later, and it went when the owner ended. It is in the state `created` and never runs. Not seen in 122 refused creates without the proxy, 14 of them on an engine with a quarter of a CPU. `--parallel 1` would prevent it and is rejected: the create of eight services took 313 ms in place of 139 ms (median of 7), and the pulls of a new machine would run one after the other.

Status: Accepted 2026-12-24 (backlog #6585, #9883).

Decision-makers: the zukhruf session of 2026-12-24. The [README of `@zukhruf/docker-reaper`](../../../docker-reaper/README.md) names Docker Compose as a tool that takes its labels.

A killed process does not run its disposal. Its stack must go without a later run.

## Decision

1. The caller gives a `DockerOwner` and no separate client. The stack runs on the engine of the owner, `owner.docker`, so the two cannot be on different engines. Each start waits for `labels()` and puts the labels on each service, network and volume, and on each image that it builds. No object exists before its reaper answered.
2. The package has no reaper, no record of its own and no sweep.

## Considered Options

- **The labels as plain data from the caller.** A caller could pass none, and a killed stack would stay.
- **An owner that the stack makes itself.** A process that also starts containers would have two.

## Consequences

- A killed process leaves its temporary folder on its own machine. It holds the names of the variables and no value ([ADR 0004](./0004-the-package-runs-the-compose-cli-through-command-of-zukhruf-process.md)).
- `DockerOwner` gives its client as `docker` since 58c611f32 (#9903).
- A joined container belongs to another owner. The reaper disconnects it from the network of a killed stack since 561f2f2c7 (#9883), so the network goes at once and the container keeps running.

## Confirmation

Measured in semantic-layer on 2026-12-24 with 0.8.733: after a kill, the containers and volumes went, and the network stayed until the other user of the shared server ended.

The tests of this package prove the decision on the real engine. After a `SIGKILL` of the process, no container, network, volume or built image is left, also when the kill comes during the build or while a service gets ready (`src/build.test.ts`). When the stack joined a container of another owner, the stack and its network go, and that container runs on and is off the network (`src/joined-containers.test.ts`).
