# @zukhruf/compose-stack

Run an app's own Docker Compose files as a throwaway stack, and reach only what the app publishes.

Each start is a Compose project of its own: its own network, its own volumes and a random name, so many stacks run at the same time on one engine. The stack goes with its disposal, and also when the process is killed. What you get back has no way into a service: no shell, no files, no log lines and no port that the Compose files do not publish. So a test that holds a stack can only test the app as a black box.

The package is a primitive beside [`@zukhruf/docker`](../docker/README.md). It does not depend on a `@testrig` package and knows no database, no test runner and no app.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```ts
import { ComposeStack } from '@zukhruf/compose-stack';
import { Docker } from '@zukhruf/docker';
import { DockerOwner } from '@zukhruf/docker-reaper';

const docker = await Docker.connect({
  environment: process.env,
  clock: globalThis,
});
const owner = new DockerOwner({
  docker,
  images: { lease: 'busybox:1.37.0', reaper: 'docker:28.5.2-cli' },
  clock: globalThis,
});
const stacks = new ComposeStack({
  owner,
  environment: process.env,
  clock: globalThis,
  name: 'shop',
  files: ['/repo/infra/compose.yml', '/repo/infra/compose.test.yml'],
});

await using stack = await stacks.start({
  start: ['api'],
  logDirectory: '/repo/test-output/stacks/api-is-healthy',
});
const response = await stack.fetch('http://api:3000/health');
```

Build one `ComposeStack` for each app, and call `start()` for each test or run.

## Reach what the app publishes

The Compose files already say what is public: the `ports` of each service.

```yaml
services:
  api:
    build: .
    ports: ['3000'] # reachable, as http://api:3000
  search: # no ports: not reachable
    image: search:1
```

`stack.fetch` and `stack.proxy` reach the container port of each published port, under the name of its service. The app sees the same `Host` that its other services use. Every other name and port is refused. No port of a service is opened on the engine's host, so stacks never collide on one ([ADR 0002](./docs/adr/0002-a-started-stack-gives-no-way-into-a-service.md), [ADR 0005](./docs/adr/0005-one-ingress-proxy-passes-only-the-ports-that-the-compose-files-publish.md)).

`stack.fetch` is the `fetch` of the platform, so it takes the same `Request` and `FormData` and gives the same `Response`. A URL that the files do not publish rejects with a `TypeError` before anything is sent:

```
The Compose files do not publish port 9090 of "api", so the stack does not reach it. They publish api:3000.
```

`stack.proxy` is for a client that takes an HTTP proxy, such as a browser. It answers 403 to what the files do not publish. A tool that cannot use an HTTP proxy, such as mcp-fuzzer or Specmatic, runs as a service in a Compose file of its own, beside the files of the app.

## Leave a service out with its profile

A service with `profiles` runs only when `COMPOSE_PROFILES` names one of them. It is a variable of `start()` as the others are, and a name in `start` alone does not turn a profile on:

```ts
await using stack = await stacks.start({
  logDirectory,
  start: ['api'],
  variables: { COMPOSE_PROFILES: 'api' },
});
```

A `depends_on` with `required: false` to a service whose profile is off does not count. Without `required: false`, Compose refuses the files, and the start rejects with a `ComposeCommandError` ([ADR 0003](./docs/adr/0003-a-stack-runs-the-apps-own-compose-files-changed-as-data.md)).

## Join a container that runs outside the stack

A stack can use a server that many stacks share, such as one database server for a whole test run. Name the container, and the services reach it under that name:

```ts
await using orders = await postgres.database(); // of @testrig/postgres

await using stack = await stacks.start({
  logDirectory,
  containers: { postgres: orders.containerId },
  variables: {
    ORDERS_HOST: 'postgres',
    ORDERS_DATABASE: orders.database,
    ORDERS_USER: orders.user,
    ORDERS_PASSWORD: orders.password,
  },
});
```

The caller makes the database and drops it. `await using` disposes in reverse order, so the stack is down before the database goes. A joined container is not published, so `stack.fetch` and `stack.proxy` do not reach it. One container can have two names: give both names the same id. An id that no container has rejects the start with an error that has the name and the id. The package reads no meaning in the container ([ADR 0001](./docs/adr/0001-the-stack-is-a-docker-primitive-that-joins-containers-and-knows-no-database.md)).

## Run an emulator that no registry has

Each service of a stack is in a Compose file. A package can ship the build folder of an image, and then the file builds it, as it builds the app. The test issuer of [`@testrig/oidc`](https://github.com/ezzabuzaid/testrig/tree/main/packages/oidc) is one:

```yaml
services:
  issuer.localhost:
    build: ../node_modules/@testrig/oidc/dist/issuer.image
    environment:
      OIDC_ISSUER_CONFIG: >-
        {
          "resources": [{
            "resource": "http://api:3000",
            "scopes": ["openid", "email"],
            "identityClaims": ["email"]
          }]
        }
    ports: ['8080']
```

A value that only the code knows, such as the name of a fresh database, comes in through `variables`. Each character of it arrives as given. The names `PATH`, `PWD`, `COMPOSE_PROJECT_NAME`, `DOCKER_HOST` and `DOCKER_CONTEXT` are the exception: the Docker CLI has its own, so a variable with one of them rejects the start with a `TypeError`, and a file that reads `${PATH}` gets the `PATH` of the CLI ([ADR 0004](./docs/adr/0004-the-package-runs-the-compose-cli-through-command-of-zukhruf-process.md)).

## Stop a service and read its exit code

```ts
const code = await stack.stop('api');
```

It sends the stop signal of the service, waits for the end and gives the exit code. A service that does not end in its `stop_grace_period` is killed, which gives 137. A service that ended before gives its exit code. A service with more than one container (`deploy.replicas`) gives 0 only when each container ended with 0, else the first other code.

An abort of the `signal` ends the wait and rejects with its reason. The engine goes on with the stop. When the stack goes down, a stop that still waits rejects with a `TypeError`, and so does a stop after it.

## Find out why it failed

- A start in which a service fails rejects with `ComposeStackStartError`. A service failed when it exited with a code that is not 0, or when it is unhealthy or dead. The message has the last lines of each failed service, for a person to read.
- A start that fails with no failed service rejects with `ComposeCommandError`, which has the arguments, the exit code and the stderr of the Compose command. Examples: files that do not resolve, a build that fails, a name in `start` that is no service, and a program that the engine cannot start.
- A stack whose end fails after a failed start still rejects with the error of the start. A `ComposeStackStartError` or a `ComposeCommandError` then has both failures in its `cause`, a `SuppressedError`.
- The disposal stops each service and writes its whole output, stdout and stderr, to `<logDirectory>/<service>.log`. A service that wrote nothing has an empty file. `ingress.log` shows each request that came to the ingress, also the ones that it refused. A start that fails after the containers exist writes the same files, because its error has only the last lines.
- A log that cannot be written rejects the disposal, after the stack is down. After a start that failed with a `ComposeStackStartError`, the message of that error has both failures.
- Name the directory after the test, so that the log of a failed test is easy to find. The disposal makes the directory. Keep it out of the build context of your images, or each run builds them again. A running test has no log to assert on ([ADR 0008](./docs/adr/0008-the-output-of-the-services-goes-to-a-directory-at-the-disposal.md)).

## API

```ts
import type { Clock } from '@zukhruf/async';
import type {
  CancelOptions,
  ContainerState,
  Environment,
} from '@zukhruf/docker';
import type { DockerOwner } from '@zukhruf/docker-reaper';

export interface ComposeStackOptions {
  /** Each service, network, volume and built image of a stack belongs to it, on its engine. It must live longer than each stack. */
  readonly owner: DockerOwner;
  /** Only `PATH` is read, to find the Docker CLI. */
  readonly environment: Environment;
  /** Runs the grace that a cancelled Compose command gets to end. */
  readonly clock: Clock;
  /** The start of each project's name, and the name in the tags of its built images. */
  readonly name: string;
  /** Absolute paths. */
  readonly files: readonly [string, ...string[]];
}

export interface StartSettings {
  /** Where the disposal writes `<service>.log` of each service. An absolute path, one for each start. */
  readonly logDirectory: string;
  /** What to start, with what it depends on. Default: each service. */
  readonly start?: readonly [string, ...string[]];
  /** The variables of the Compose files. No `.env` file is read, and no variable of this process but `PATH`. */
  readonly variables?: Readonly<Record<string, string>>;
  /** The name in the stack → the id of a container outside it. */
  readonly containers?: Readonly<Record<string, string>>;
}

export class ComposeStack {
  constructor(options: ComposeStackOptions);
  start(
    settings: StartSettings,
    cancel?: CancelOptions,
  ): Promise<StartedComposeStack>;
}

export interface StartedComposeStack extends AsyncDisposable {
  /** A URL that the Compose files do not publish rejects with a `TypeError`. */
  readonly fetch: typeof globalThis.fetch;
  /** For a client that takes an HTTP proxy, such as a browser. */
  readonly proxy: URL;
  /** Sends the stop signal, waits for the end and gives the exit code. */
  stop(service: string, cancel?: CancelOptions): Promise<number>;
}

/** What the engine said about a service when the start failed. */
export type ServiceState = {
  readonly name: string;
  readonly health?: string;
} & (
  | { readonly state: 'exited'; readonly exitCode: number }
  | {
      readonly state:
        Exclude<NonNullable<ContainerState['Status']>, 'exited'> | 'unknown';
    }
);

/** What the engine said about a container of a service when the start failed. */
export interface ServiceReport {
  readonly state: ServiceState;
  readonly failed: boolean;
  /** The last lines of the output. */
  readonly tail: string;
}

export class ComposeStackStartError extends Error {
  readonly services: readonly ServiceState[];
  constructor(
    project: string,
    reports: readonly ServiceReport[],
    options?: ErrorOptions,
  );
}

export class ComposeCommandError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number;
  readonly stderr: string;
}
```

A name that is used twice rejects the start with a `TypeError` before anything is created: a key of `containers` that is a service of the files, and a service or a key of `containers` with the name `ingress`, which is the stack's own. `API` and `api` are the same name, because the DNS of the engine does not regard case. `stop()` of a name that is not a started service of the stack rejects with a `TypeError` too, and that includes a joined container.

## What happens underneath

| Call         | Underneath                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start()`    | `docker compose config` resolves the files. The model is changed as data. `docker compose build` runs once in each process, and once more for the kept images that are missing or have other layers ([ADR 0007](./docs/adr/0007-the-images-of-a-stack-are-built-once-in-each-process-under-a-tag-of-its-own.md)). `docker compose create`, then each container of `containers` joins the network, then `docker compose up --wait --no-build` |
| `fetch()`    | Through the ingress, the one published port of the stack: a `CONNECT` tunnel on Node, and an `http://` request in absolute form on Bun                                                                                                                                                                                                                                                                                                       |
| `stop()`     | Stop and wait, through the Engine API                                                                                                                                                                                                                                                                                                                                                                                                        |
| the disposal | Each service stops, its output goes to `logDirectory`, each joined container leaves the network, then `docker compose down --volumes`                                                                                                                                                                                                                                                                                                        |
| a `SIGKILL`  | The reaper of the owner removes the containers, the volumes, the network and the images that the stack ran, not the kept images ([ADR 0006](./docs/adr/0006-the-owners-labels-remove-the-stack-of-a-killed-process.md))                                                                                                                                                                                                                      |

One kept image for each built service stays on the engine after the process, as `compose-stack-kept:<name>.<service>`, so the next run does not unpack its layers again. No stack runs it, and a build that gives other layers replaces it. Give each app a `name` of its own, or two apps replace the kept images of each other. This removes those of the app `shop`:

```sh
docker image prune --all --filter label=dev.zukhruf.compose-stack.kept=shop
```

Give the build folders of two apps different names, or files of different sizes or times. BuildKit names a build folder by its last part only, and takes a file with the size and the time of the last build as unchanged. So `a/app` and `b/app`, each with a file that was written at the same moment with the same size, can get the file of the other. No setting of Docker changes that ([docker/buildx#4269](https://github.com/docker/buildx/issues/4269), #10305). A file that a person edits has a new time.

When the engine refuses to create a container, the start rejects and its containers, network and volumes go at once. On a machine that is very slow, the engine can finish the create of another container after that. That container never runs, and the reaper removes it when the process ends (#10012).

The machine needs the Docker CLI with the Compose v2 plugin ([ADR 0004](./docs/adr/0004-the-package-runs-the-compose-cli-through-command-of-zukhruf-process.md)).

## Now, later, never

| Now                                        | Later                                                                                                                                                                  | Never                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `start`, `fetch`, `proxy`, `stop`          | An allow-list for calls to the internet. Until then a service reaches no internet host                                                                                 | A container handle, `exec`, files, log lines or the name of the project |
| `variables`, `containers`                  | An engine over SSH (#9670). Until then the engine runs on the machine of the process, so the tests of an app fail from a Mac whose `DOCKER_CONTEXT` is another machine | A database, a login, a seed, or a service that is not in the files      |
| Build once in each process, `logDirectory` | A one-off command of a service, when a consumer needs it                                                                                                               | A default for the environment or the clock                              |

## The same concepts in other systems

| Concept                               | Other systems                                                                                                                                                                                                                                              |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ComposeStack`                        | `ComposeStack` of Testcontainers for Go, `DockerComposeEnvironment` of Testcontainers for Node, `ComposeContainer` of Testcontainers for Java and .NET                                                                                                     |
| No way into a service                 | [.NET Aspire](https://aspire.dev/testing/overview/) calls it closed-box testing: a test has no "direct access to internal services or components". [Testcontainers for Node](https://node.testcontainers.org/features/compose/) gives the container itself |
| Settings through `variables`          | .NET Aspire: a test influences the app "through environment variables or configuration settings"                                                                                                                                                           |
| `ports` as the list of what is public | `ports` of the [Compose Specification](https://github.com/compose-spec/compose-spec/blob/main/05-services.md#ports)                                                                                                                                        |

## Why no npm package does this

No maintained JavaScript implementation of Compose exists, so each candidate runs the CLI (read on 2026-12-22).

| Package                            | Why it does not fit                                                                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker-compose` 1.5.0             | Takes no `AbortSignal` and starts no process group, so a killed process leaves `compose up` running. It waits 500 ms after each exit                                      |
| `@terascope/docker-compose-js` 2.4 | Takes no signal, and gives the environment of the process to the stack                                                                                                    |
| `dockerode-compose` 1.4.0          | Implements Compose again; last changed on 2023-10-11                                                                                                                      |
| Testcontainers                     | Its handle gives the container, so a test can reach inside. Ezz also ruled it out on 2026-12-22, because `@testrig/containers` (then `@zukhruf/testing`) competes with it |

## Decisions

1. [The stack is a Docker primitive that joins containers and knows no database](./docs/adr/0001-the-stack-is-a-docker-primitive-that-joins-containers-and-knows-no-database.md)
2. [A started stack gives no way into a service](./docs/adr/0002-a-started-stack-gives-no-way-into-a-service.md)
3. [A stack runs the app's own Compose files, changed as data](./docs/adr/0003-a-stack-runs-the-apps-own-compose-files-changed-as-data.md)
4. [The package runs the Compose CLI through Command of @zukhruf/process](./docs/adr/0004-the-package-runs-the-compose-cli-through-command-of-zukhruf-process.md)
5. [One ingress proxy passes only the ports that the Compose files publish](./docs/adr/0005-one-ingress-proxy-passes-only-the-ports-that-the-compose-files-publish.md)
6. [The owner's labels remove the stack of a killed process](./docs/adr/0006-the-owners-labels-remove-the-stack-of-a-killed-process.md)
7. [The images of a stack are built once in each process, under a tag of its own](./docs/adr/0007-the-images-of-a-stack-are-built-once-in-each-process-under-a-tag-of-its-own.md)
8. [The output of the services goes to a directory at the disposal](./docs/adr/0008-the-output-of-the-services-goes-to-a-directory-at-the-disposal.md)
