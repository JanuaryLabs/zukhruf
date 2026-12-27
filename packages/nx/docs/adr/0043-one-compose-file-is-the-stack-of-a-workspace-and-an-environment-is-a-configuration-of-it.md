# One compose file is the stack of a workspace, and an environment is a configuration of it

Status: Accepted 2026-12-27 (backlog #11645, #11629, #11416).

Status, 2026-12-27 (#11645, step 2): decision 8 is built, and it settles the watch command and the variables of the app's service. `serve` is `docker compose up --build --watch <service>`. The `command` of the service is `${<NAME>_WATCH:+node --watch …}`: a laptop sets the variable, and without it the command is empty and the `CMD` of the image runs. The image of `--bundler=esbuild` has no source, so the same variable names the stage `watch` of the `Dockerfile`, `target: ${<NAME>_WATCH:+watch}`: with a second variable for the stage, a file that had only one of the two ended the container. That stage has the source and the built workspace packages, and not the build of the app, so a type error of the app does not stop `serve`. A save takes as long as with `none` (a median of 0.94 s and 0.96 s over 10 saves each). `docker:build` goes with `docker:run` of decision 13, because no generator, workflow or e2e script used it.

Status, 2026-12-27 (#11645, step 2b): the service of an app is three entries, which settles how production pulls what a laptop builds (decision 8). `docker compose up --build`, the command of Dokploy, builds each service that has a `build`, whatever its `pull_policy` (Compose 5.6.1, `create.go`, and eight runs), and production has no source. So `<name>` has the keys of every environment and `extends: { service: '<name>-build${<NAME>_IMAGE:+-off}' }`. With no `<NAME>_IMAGE` it extends `<name>-build`, which has `build`, `command` and `develop`; with one it extends `<name>-build-off`, which has none of them. Each part has its own name as its profile, which no environment names, so it never starts by itself. The name of the service is the same everywhere. A generator moves the three together, and only while all three have the values that it wrote. The other forms that were tried are in `~/.claude/scratch/research/compose-build-or-pull-one-file-2026-12.md`.

Status, 2026-12-27 (#11645, step 4): decision 10 is built, with these choices. `migrate` has the parts of the app's service, by `MIGRATE_IMAGE`. The URL of the database by its service name is in the part `<name>-build`, not in `<name>`: `environment` wins over `env_file`, so in `<name>` it would replace the URL of production, and a default such as `${CONNECTION_STRING:-…}` would take the address of the laptop, because Nx loads the app's `.env` into the shell of `serve`. The health check asks over TCP, as the one of `dokploy` does: the server that the Postgres image starts to make the database answers on its socket only. `up` of the db package starts `database` and applies the migrations from the source, and `^up` of `serve` runs it first. Measured with Compose 5.6.1: with `required: false`, a `migrate` that exits 1 does not stop the app, which starts with a warning. Decision 11 must settle that for production, where today's template stops.

Decision-makers: Ezz, on one stack with a configuration for each environment in place of a file for each, on a compose file that the generator emits and the user owns, on a stack in place of a process for each test, on the app in the stack on a laptop if it is fast, on the name `compose.yml`, on ClickStack without its UI as the default local telemetry, and on no backward compatibility (2026-12-27); the semantic-layer session of 2026-12-27 on the rest, from the probes below.

The generators wrote one compose file for each environment. `prisma` wrote `compose.dev.yml`, with Postgres, for a laptop. `dokploy` wrote `infra/compose.dokploy.yml`, with the app, the same Postgres image and the migration, for production. A test had none: `node-app` wrote a harness that starts the server as a process, and semantic-layer wrote a compose file for tests by hand, which loads its laptop file and replaces a service of it with `!override`. So one service was declared up to three times, and a change of it had to be made in each file.

Each environment already got its values as configuration: `.env` on a laptop, the variables of `startServer(t, { variables })` in a test, and the env map of the OpenTofu module in production. Only the file was written again.

A generated backend also wrote its log into a file (`FileSink`, `LOG_DIR`), which an agent read. On a laptop its traces went nowhere, as nothing received OTLP there.

## Decision

1. **`compose.yml` at the workspace root is the stack: every service that the workspace runs.** The generators add services to it. The user owns it and adds his own, such as a database that no generator knows or a stand-in for a third party.
2. **An environment is an env file, not a compose file.** `COMPOSE_PROFILES` names the services that run, and variables give the ports, the images and the endpoints. A laptop has the root `.env`, a test has the variables that its harness gives, and production has the env map that OpenTofu stores in Dokploy, which Dokploy writes to `.env` beside the file.
3. **Each service has a profile**, so no service starts unless an environment names it. The profile of a service that a generator writes is the service's name, and the services of one concern share one profile (`telemetry`).
4. **The file has no `${NAME:?…}`.** A required variable of a service fails the whole file, also when the profile of that service is off. A value that an environment gives is a bare name under `environment`, or comes from the env file. The app's `env.ts` refuses a missing variable when the server starts.
5. **A `depends_on` to a service that an environment can turn off has `required: false`.** In a test the database is the shared server of `@zukhruf/testing`, so the `database` service is off and the app still starts.
6. **What differs by environment and is not a value is still a variable.** The network that production's Traefik reads is `external: ${…:-false}` with its name in a variable. A step that prepares a service after its start is a `post_start` hook of the file, not a second command of a target.
7. **A generator adds a service that is missing and keeps a service that is there**, with its comments ([ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md), decision 4). A change of a service that a generator wrote reaches a repo by an Nx migration.
8. **`node-app` adds the app's service**, with a `build` and an `image`: a laptop and a test build it from the source, and production pulls it. On a laptop the app runs in the stack: Compose watch copies a changed file into the container (`develop.watch`, `action: sync`), and Node restarts inside it.
9. **`node-app` adds the local telemetry, ClickStack without its UI**: ClickHouse with a memory limit of 512 MiB, the ClickStack collector, and the MCP server of ClickHouse. The backend sends its logs by OTLP as it sends its traces, to the one endpoint of `OTEL_EXPORTER_OTLP_ENDPOINT`, and `FileSink` and `LOG_DIR` leave its `logging.ts`. An agent reads the logs through MCP, as it does in production. In production the profile is off and the endpoint names the real backend.
10. **`prisma` adds `database` and the one-shot `migrate`**, and writes no `compose.dev.yml`. On a laptop the migrations run from the source, so `migrate`, which runs the built migration image, is on in production only.
11. **`dokploy` writes no service.** The OpenTofu module reads the root `compose.yml`, and its env map names the profiles of production.
12. **A test starts a stack, never a process.** The harness is `startServer` over `@zukhruf/compose-stack` and the same file (#11416).
13. **Nothing of the old layout is kept.** `compose.dev.yml`, `infra/compose.dokploy.yml`, the process harness and the `docker:run` target go. An Nx migration moves a repo that has them.

Each decision is built by its own step, and that step settles what this record leaves open: the form of the watch command that only a laptop runs, the variables of the app's service, and one address of a local OpenID issuer for a browser on the host and a server in the stack.

## Considered Options

- **A compose file for each environment, with a shared base and overrides.** REJECTED by Ezz: "instead of having multiple configuration for each environment, I would rather have one configuration or one stack if possible and multiple configuration". It is also what the generators had, with one service written three times.
- **A compose file that `@zukhruf/nx` ships, and one telemetry receiver for the machine.** REJECTED by Ezz: a file inside the package can be changed only by changing zukhruf. The file is emitted and the user composes it.
- **A generator for each database.** Not selected. A SQL Server service would have one consumer. The user writes into the file a service that no generator knows.
- **The app as a process on the host of a laptop.** Not selected. It is 0.5 s faster for each save, and it leaves a laptop as the one environment that does not run the image.
- **`develop.watch` with `action: sync+restart`.** Not selected: its worst save took 6.9 s, and a syntax error stops the container.
- **otel-desktop-viewer as the local telemetry.** Not selected. Its newest release, 0.10.1, has no MCP server; the one on its main branch is not released.
- **VictoriaLogs with VictoriaTraces.** Not selected. They are the lightest that passed, but they are four containers with two endpoints and two MCP servers, and their query languages are not the SQL of production.
- **A file drain beside OTLP.** REJECTED by Ezz, given a local receiver. `FileSink` had two consumers, this template and semantic-layer.

## Consequences

- A laptop needs Docker to serve a generated backend.
- The local telemetry uses about 254 MiB when it is empty. Below a limit of 512 MiB ClickHouse loses data while its health check passes, so the limit is never lower.
- A save reaches the running server in about 0.9 s, against about 0.4 s for a process on the host.
- Better Stack stores an OTLP log in another shape than its HTTP drain does, so a host that moves its logs to OTLP changes its queries with the move.
- Turning a profile off in production does not remove the containers of that profile.
- Not proven: that an agent writes good SQL on the tables of ClickStack with no help, the telemetry of several repos for days, and a debugger's path mapping for an app in a container.

## Confirmation

Each probe ran on 2026-12-27 with Docker Compose 5.6.1, and its report is in `~/.claude/scratch/research/` under the name given.

- One file and two env files: `COMPOSE_PROFILES` gave `database, telemetry` for one and `app, database` for the other, and `'127.0.0.1:${DATABASE_PORT:-0}:5432'` gave a fixed port and a free one.
- A `${NAME:?…}` of a service whose profile is off failed the file ("required variable … is missing a value"); a bare name did not, and passed a given value.
- `depends_on` with `required: false`, `env_file` with `required: false`, a `post_start` hook and a network that is external by a variable each ran as decided.
- The `yaml` package's document API added a service to a file that a person had edited, kept his services and comments, and changed nothing on a second run.
- Dokploy 0.31.4 and 0.32.0, by their source, write the stored env to `.env`, pass it with `--env-file`, and keep `profiles` when they rewrite the file (`dokploy-compose-profiles-2026-12`).
- The module `opentofu/dokploy-stack/main.tf:21` collects only `${NAME}` placeholders, so a default or a bare name passes its check.
- Compose watch, 40 saves for each form on a loaded machine: a median of 0.94 s for `sync` with `node --watch` in the container, 1.04 s and a worst of 6.9 s for `sync+restart`, 0.41 s for `node --watch` on the host. Watch cannot delete a file in the container while the image copies `src` as root (`compose-watch-latency-2026-12`).
- ClickStack without its UI, with evlog 2.41.0 logs and Node SDK spans: 254 MiB empty and 330 MiB after 10,000 logs and 20,000 spans at a limit of 512 MiB, healthy in 4.9 s, and through MCP server 0.10.0 the last logs of a service, the logs with a `requestId`, an `event` or a `status`, and a trace with its logs (`clickstack-headless-2026-12`). The Victoria pair and otel-gui are in `local-otlp-mcp-2026-12`, and otel-desktop-viewer in `odv-mcp-probe-2026-12`.
