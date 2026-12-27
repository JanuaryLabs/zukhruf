# A stack runs the app's own Compose files, changed as data

Status: Accepted 2026-12-24 (backlog #6585). Carried over from the first version. Amended 2026-12-27 (#11675): item 3 drops a `depends_on` that is not required and names a service that the model does not have.

Decision-makers: the semantic-layer session of 2026-12-22, from its probes, and the zukhruf session of 2026-12-24 for items 2 and 5, after Ezz asked why a service is defined in the files and also at runtime. Ezz ruled on 2026-11-29 that a stack runs the app's production Compose as a black box.

A test must run what the app runs. The Compose files already say that. A stack differs from them in fixed ways: its name, its network, its labels and its published ports.

## Decision

1. The files are the app's own, as absolute paths. The package has no format of its own.
2. `docker compose config --format json` merges the files, replaces the variables and gives one model. The variables are the ones of `start()`, and no `.env` file gets in, and no variable of the process but `PATH`, which the CLI needs. Each character of a value arrives as given ([ADR 0004](./0004-the-package-runs-the-compose-cli-through-command-of-zukhruf-process.md)).
3. The package changes that model as plain data. The project gets a random name. Each service is on one internal network only. `ports` and `container_name` go, and an image name takes the place of `build`. `logging` goes, because with it a stack would send its output to the log server of the app, or, with the driver `none`, leave nothing to read ([ADR 0008](./0008-the-output-of-the-services-goes-to-a-directory-at-the-disposal.md)). The `name` of a volume goes too, unless the volume is `external`: with it, all stacks would share one volume, and `down --volumes` would delete the one of a developer. A `depends_on` with `required: false` goes when its service is not in the model: Compose leaves out a service whose profile is off but keeps the `depends_on`, and then refuses its own output. The labels of the owner come in. The ingress joins.
4. The network takes a /26 of `10.237.0.0/16` that the package draws, and draws again when the engine says that it is taken. So stacks do not use up the default address pools of the engine.
5. Each service is in a file. `start()` takes no service, only variables.

## Considered Options

- **The model in a file, as in the first version.** The resolved model holds each password, and a killed process leaves its temporary files. So the model goes over stdin, as `-f -`.
- **A second Compose file that overrides the first.** It changes only what it names, so a production network that it does not know stays.
- **Services as an option of `start()`, as in the first version.** Its one use was the test issuer of `@zukhruf/testing`. That package ships the build folder of the image, so a Compose file builds it and holds its settings. With the option, a reader must look in two places to know what runs, `depends_on` names a service that no file has, and a test can add a service that mounts the app's volumes.
- **A random generator as an option, as in the first version.** It let a test choose the subnets. No caller needs it, and `@zukhruf/docker`, `@zukhruf/docker-reaper` and `@zukhruf/testing` draw their names themselves.
- **A Compose file for tests only.** It is a second copy of the app's services and drifts from them.

## Consequences

- The package depends on the shape of `config --format json` of Compose v2.
- A service that must reach the internet cannot, until the allow-list exists.

## Confirmation

The first version proves items 1 to 4 with tests on Compose 5.6.1. `src/compose-stack.test.ts` proves the drop of a `depends_on`, on the same version. `config` writes the short form of `depends_on` as an object with `required: true`, and refuses the files itself when a required service is missing (probed on 2026-12-27). Item 5 was probed on 2026-12-24 with the first version and `@zukhruf/testing` 0.8.733: a Compose file with `build: …/dist/oidc/issuer.image` built the issuer, a service with `depends_on: service_healthy` waited for it, the service and the test read the same `issuer`, and a whole sign-in through `stack.fetch` gave a token. A second probe passed JSON with quotes, `$`, a backslash and `#` as a variable: the container got the same bytes. Testcontainers for Go changes the loaded project in the same way (`modules/compose/compose_api.go`).
