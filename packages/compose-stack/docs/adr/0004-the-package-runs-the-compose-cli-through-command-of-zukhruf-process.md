# The package runs the Compose CLI through Command of @zukhruf/process

Status: Proposed 2026-12-24 (backlog #6585, #9668). Carried over from the first version.

Decision-makers: the semantic-layer session of 2026-12-22, from the source of the npm packages. Ezz ruled out Testcontainers on the same day.

The Docker Engine API has no Compose. No maintained JavaScript implementation exists, and the README of `@zukhruf/docker` leaves Compose to the CLI. `@zukhruf/testing` says that it uses no Docker CLI.

## Decision

1. Each call runs `docker compose` v2 through `Command` of `@zukhruf/process`, with `cliEnvironment` of the client and `PATH`, and nothing else in its environment.
2. A call takes the signal of the caller and has no time limit of its own.
3. An exit code that is not 0 rejects with `ComposeCommandError`.
4. The package is one of its own, so what `@zukhruf/testing` says stays true.

## Considered Options

- **The npm package `docker-compose`.** It takes no signal and starts no process group.
- **Compose again in JavaScript.** `dockerode-compose` tried it and last changed in 2023.

## Consequences

- The machine needs the Docker CLI with the Compose v2 plugin.
- Each start runs about five CLI processes.

## Confirmation

`Command` ends its child also after a `SIGKILL` of the parent ([process ADR 0004](../../../process/docs/adr/0004-a-started-process-ends-with-its-parent-also-when-the-parent-is-killed.md)), so no CLI creates an object after the reaper ran.
