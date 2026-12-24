# The package runs the Compose CLI through Command of @zukhruf/process

Status: Accepted 2026-12-24 (backlog #6585, #9668). Carried over from the first version.

Decision-makers: the semantic-layer session of 2026-12-22, from the source of the npm packages. Ezz ruled out Testcontainers on the same day.

The Docker Engine API has no Compose. No maintained JavaScript implementation exists, and the README of `@zukhruf/docker` leaves Compose to the CLI. `@zukhruf/testing` says that it uses no Docker CLI.

## Decision

1. Each call runs `docker compose` v2 through `Command` of `@zukhruf/process`, with `cliEnvironment` of the client, `PATH` and the values of the variables, and nothing else in its environment.
2. No value of a variable is on the disk. The env file has each name with a reference, such as `TOKEN=${VALUE_<32 hex digits>_0}`, and Compose takes the value from the environment of that one call. The digits are random for each start, because the environment beats the env file: a caller's variable with the name of a reference would lose its value. A killed process leaves only the names.
3. A call takes the signal of the caller and has no time limit of its own.
4. An exit code that is not 0 rejects with `ComposeCommandError`.
5. The package is one of its own, so what `@zukhruf/testing` says stays true.

## Considered Options

- **The npm package `docker-compose`.** It takes no signal and starts no process group.
- **The values in the env file, as in the first version.** They stayed in the temporary folder of a killed process.
- **The env file over stdin.** Compose reads the file more than once, so the second read finds nothing (Compose 5.6.1).
- **Compose again in JavaScript.** `dockerode-compose` tried it and last changed in 2023.

## Consequences

- The machine needs the Docker CLI with the Compose v2 plugin.
- Each start runs about five CLI processes.
- `PATH` and the names of `cliEnvironment` (`DOCKER_HOST`, `DOCKER_CONTEXT`) are the CLI's own, and the environment beats the env file. So a variable with one of these names cannot reach the files, and `start()` rejects with a `TypeError` that names it, before it makes anything. A file that reads `${PATH}` gets the `PATH` of the CLI, and `${DOCKER_HOST}` gives the engine of the client. No code can prevent that, because the CLI needs both. Compose sets `COMPOSE_PROJECT_NAME` and `PWD` itself after it reads the env file, so `start()` refuses these two in the same way. Of 31 names that Compose or the CLI knows, these are the only two (probed on 2026-12-24 with Compose 5.6.1).
- Linux limits one string of an environment to 128 KiB, so a longer value fails the start.
- Another program of the same user can read the environment of a running CLI process, as it could read a file of that user.

## Confirmation

`Command` ends its child also after a `SIGKILL` of the parent ([process ADR 0004](../../../process/docs/adr/0004-a-started-process-ends-with-its-parent-also-when-the-parent-is-killed.md)), so no CLI creates an object after the reaper ran.
