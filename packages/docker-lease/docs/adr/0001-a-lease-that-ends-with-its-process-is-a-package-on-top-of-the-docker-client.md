# A lease that ends with its process is a package on top of the Docker client

Tests changed on 2026-12-29 (#11961, #9631): the tests of `@zukhruf/docker` that use a real engine have a project of their own, `packages/docker-tests`, which uses `@zukhruf/docker-reaper`. Their copy of the lease is deleted.

Status: Accepted 2026-12-22 (backlog #8564).

Decision-makers: Ezz decided on 2026-12-22 that the code gets a package of its own and does not go into `@zukhruf/docker` ("So I don't want to mix."). He approved the name, the API and the public release on the same day.

A container that ends with its owner is in three places: the claim of `DockerEngineStore` of `@zukhruf/mutex`, `EngineLease` of `@zukhruf/testing`, and a cut-down copy in the tests of `@zukhruf/docker`. Its keep-alive byte is in five. Three places are the limit of the Rule of Three ([root ADR 0001](../../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md), rule 2).

`@zukhruf/docker` is a client of the Engine API. It chooses no image and holds no shell script. A lease needs both, and the engine has no request that does its work.

## Decision

1. The lease is a base package, `std:base`. It depends on `@zukhruf/docker` and `@zukhruf/lease`.
2. Its name is `@zukhruf/docker-lease`. Kubernetes uses one word, Lease, for both uses of this package: the heartbeat of a node, which has no rival, and leader election, which has one holder. `@zukhruf/lease` gives the signal of the loss, and the prefix names the technology, as `sqlite-notify` does.
3. The package has no fencing token and no queue. They stay in `@zukhruf/mutex`.

## Considered Options

- **In `@zukhruf/docker`.** Consul and redis-py keep their lock in the client. etcd, client-go and Curator put it in a layer on top, and so does Docker: `moby/client` has no such helper, and the reaper of Testcontainers is built on the client. A helper that is made of several requests is a layer on the client.
- **In the reaper package.** The mutex needs a lease and no reaper.
- **`docker-session`, after `Session` of etcd.** The Engine API has a `/session` request, which is the session of a BuildKit build.
- **`docker-presence`, after `Presence` of `@zukhruf/fs`.** The word does not cover a name that has one owner at a time.

## Consequences

- The tests of `@zukhruf/docker` cannot import this package while they are in the project of `@zukhruf/docker`. Their copy stays until they have a project of their own.
- On the project graph of 2026-12-22, a change of this package retests 41 projects, and the graph has no cycle.
