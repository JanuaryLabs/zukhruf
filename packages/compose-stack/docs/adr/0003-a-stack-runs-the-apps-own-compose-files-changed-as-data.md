# A stack runs the app's own Compose files, changed as data

Status: Proposed 2026-12-24 (backlog #6585). Carried over from the first version.

Decision-makers: the semantic-layer session of 2026-12-22, from its probes. Ezz ruled on 2026-11-29 that a stack runs the app's production Compose as a black box.

A test must run what the app runs. The Compose files already say that. A stack differs from them in fixed ways: its name, its network, its labels and its published ports.

## Decision

1. The files are the app's own, as absolute paths. The package has no format of its own.
2. `docker compose config --format json` merges the files, replaces the variables and gives one model. The variables come from an env file that the package writes, so no `.env` file and no variable of the process gets in.
3. The package changes that model as plain data. The project gets a random name. Each service is on one internal network only. `ports` and `container_name` go, and an image name takes the place of `build`. The labels of the owner come in. `services` and the ingress join.
4. The network takes a /26 of `10.237.0.0/16` that `random` draws, and draws again when the engine says that it is taken. So stacks do not use up the default address pools of the engine.

## Considered Options

- **A second Compose file that overrides the first.** It changes only what it names, so a production network that it does not know stays.
- **A Compose file for tests only.** It is a second copy of the app's services and drifts from them.

## Consequences

- The package depends on the shape of `config --format json` of Compose v2.
- A service that must reach the internet cannot, until the allow-list exists.

## Confirmation

The first version proves it with tests on Compose 5.6.1. Testcontainers for Go changes the loaded project in the same way (`modules/compose/compose_api.go`).
