# A generated Dockerfile names no frontend, and a target before serve refreshes the base image

Tests changed on 2026-12-30 (#11966): the test that the target pulls the image of the Dockerfile stays for `--bundler=esbuild` only. Of `pull-base-image-in-serve.test.ts`, these are deleted: the backends that end as fresh ones, the second run, and the runtime image that the target does not pull. The directive of a person stays.

Status: Accepted 2026-12-28 (backlog #11736).

Decision-makers: Ezz, on 2026-12-28, on two splits, each in a dialog. On the syntax line he chose "remove the line, and serve pulls". On a registry that does not answer he chose "try, then go on". The semantic-layer session of 2026-12-28 decided the rest from the probes below.

`node-app` began the Dockerfile of a backend with `# syntax=docker/dockerfile:1`, and `prisma` began `Dockerfile.migration` with `# syntax=docker/dockerfile:1.7-labs`. This line is a parser directive. It names the frontend, the image that reads the Dockerfile, and BuildKit asks the registry for that image before each build, also when each layer is in the cache.

On 2026-12-28 the stack tests of semantic-layer reached their limit of 300 s. About 15 test files built the image at once, each one twice. A registry that accepts a connection and never answers held a cached build for 84.3 s in a probe, and 84 s for each of the two builds of each of 15 processes would explain that run. A second run failed with `DeadlineExceeded` at line 1 of the Dockerfile. That text was not reproduced: the probe gave a wait, and then the build passed.

The base image `node:lts-alpine` is a floating tag, so something must fetch a newer one.

## Decision

**A Dockerfile that a generator writes has no syntax directive. The target `pull-base-image`, which `serve` depends on, tries to refresh the base image and never fails `serve`.**

1. The first line of both Dockerfiles is a comment that says why there is no directive.
2. Each backend has the target `pull-base-image`: `docker pull node:lts-alpine || echo "<one sentence>"`. The sentence says that `serve` builds on the image that this machine has.
3. The `dependsOn` of `serve` has `pull-base-image` first, and so has the one of the `portless` target that `node-app` builds from it. A list that a generator wrote (none, or the `^up` of `prisma`) also gets a `"..."`. A `dependsOn` replaces the default one of `nx.json`, and Nx puts that default in the place of `"..."`, or nothing when there is none. The generator and the migration write the list with one function. The entries of a person stay in their order. A list of a person gets no `"..."`: it replaced the default of `nx.json` before the migration, and it still does. `serve` stays one plain `docker compose up`, because the generators read the services from it.
4. `compose.yml` says nothing about a pull, and a test does not run the target.
5. The migration `pull-base-image-in-serve` moves the backends that exist ([ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md)). It takes a syntax line out only when it is the one that the generator wrote. Docker reads no directive below a comment, so when a person has a directive on the next line, such as `# check=` or `# escape=`, the migration only deletes the syntax line and writes no comment above it.

## Considered Options

- **Keep the line.** Each cached build waits for a registry that hangs.
- **Remove the line, and pull nowhere.** A machine that keeps its images keeps its first `node:lts-alpine`.
- **`docker compose build --pull <service>` in the target.** It builds on the new image but does not move the tag of this machine. In the probe the `up --build` after it went back to the old image. On a machine that has no tag, `up --build` asked the registry again, and failed when the registry was stopped, with each layer in the cache.
- **`pull` in the build, from a variable that `serve` sets.** `serve` fails with no registry, also with a full cache. A variable of the shell does not turn it off, because the `env` of a target wins.
- **`docker compose up --build --pull always` in `serve`.** The flag is for the image of a service. The probe saw no request for the base of the build.
- **One build for a test run.** [ADR 0007 of compose-stack](../../../compose-stack/docs/adr/0007-the-images-of-a-stack-are-built-once-in-each-process-under-a-tag-of-its-own.md) measured it and refused it: a test must run the image of its own tree.

## Consequences

- Each start of `serve` asks the registry once. When the registry hangs, `serve` waits for the pull to give up. With a registry that accepts the connection and never answers, `docker pull` gave up after 40 s with exit 1 (one run), so `serve` goes on.
- After the pull the tag is on this machine, so each build that starts from it uses the newer image: the backend, its tests, a paired web app and `migrate`.
- While the tag is not on this machine, as on a new CI runner, a build asks the registry for the base image, and fails without it.
- A person who wrote exactly `["^up"]` by hand cannot be told from `prisma`, so that list gets a `"..."` from the migration, and a default `dependsOn` in `nx.json` then runs too.
- `docker pull` names the image, so a person who changes the base image of a Dockerfile changes the target too. The migration gives such a Dockerfile a next step that names each image that the target does not pull, and no target when the Dockerfile does not take `node:lts-alpine` at all.
- The Dockerfiles need `COPY --parents` in the frontend that the Docker Engine has. Engine 29.10.1 has it. No older Engine was tried.
- A Dockerfile that a person gave a newer feature of a frontend can need the directive again. It then pays the request at each build.

## Confirmation

Measured on 2026-12-28 with Docker Engine 29.10.1 and buildx 0.39.1, a local registry, and a Dockerfile with `COPY --parents` and `RUN --mount=type=cache` (#11736):

| A build with a full cache                                | With the line | Without it |
| -------------------------------------------------------- | ------------- | ---------- |
| requests to the registry                                 | 4             | 0          |
| a registry that refuses the connection                   | 0.35 s        | 0.35 s     |
| a registry that accepts the connection and never answers | 84.3 s        | 2.0 s      |

Measured the same day with Compose 5.6.1. The registry held a newer base image than this machine, and the Dockerfile had no syntax line:

| State of this machine                    | Command                                          | Base image in the container |
| ---------------------------------------- | ------------------------------------------------ | --------------------------- |
| the tag is there                         | `docker compose up --build`                      | old, 0 requests             |
| the tag is there                         | `docker compose build --pull`, then `up --build` | old                         |
| the tag is there                         | `docker pull`, then `up --build`                 | new, 0 requests in `up`     |
| no tag, each layer in the cache          | `docker compose up --build`                      | new, 1 request              |
| no tag, the cache full, registry stopped | `docker compose up --build`                      | none: the build fails       |
| the tag is there, registry stopped       | `docker compose up --build`                      | the one of this machine     |

- With the registry stopped, `docker compose build --pull` exits 1. `docker pull … || echo …` prints the error of Docker and the sentence, and exits 0.
- The frontend of Engine 29.10.1 also builds `COPY --parents **/package.json ./`, the form of `Dockerfile.migration`: the files keep their folders.
- `# check=error=true` and `# escape=` below a comment have no effect on Engine 29.10.1, and work as the first line.
- `src/generators/node-app/image/compose-service.test.ts`: with each `--bundler`, the target pulls the one image that the Dockerfile takes from a registry.
- `src/migrations/pull-base-image-in-serve/pull-base-image-in-serve.test.ts`: a backend of each `--bundler` and its db package end as fresh ones, a second run writes nothing, a directive of a person stays the first line, a backend on which `node-app` ran again before the migration ends as a fresh one, and a runtime image that the target does not pull gets a next step.
- `"..."` in `dependsOn`: nx 24.0.6, the lowest version of the peer range, and nx 24.1.1 have the same code for it (`mergeArrayValue` of `project-configuration/utils.js`, read on 2026-12-28). A run on nx 24.1.1 resolved `["pull-base-image", "..."]` with the default `["seed"]` to both, with the pull first.
