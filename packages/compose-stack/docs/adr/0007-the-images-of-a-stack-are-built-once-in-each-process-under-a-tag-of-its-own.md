# The images of a stack are built once in each process, under a tag of its own

Status: Proposed 2026-12-24 (backlog #6585, #9672).

Decision-makers: the semantic-layer session of 2026-12-22 for the build, and the zukhruf session of 2026-12-24 for the tag and for the build with no lease.

A test proves the working tree only when the stack runs an image of that tree. Many processes start stacks at the same time, and a build in each start is slow.

## Decision

1. The first `start()` of a `ComposeStack` runs `docker compose build`. The other starts of the process wait for it.
2. Each `ComposeStack` builds under a tag of its own, `compose-stack:<name>-<8 hex digits>-<service>`, and its stacks run that tag with `pull_policy: never`. The service is in the tag and not in the name, because a service can have capitals and the name of an image cannot. `tags` of a build go, because they could move a tag that others use. The build has the labels of the owner, so the image goes when the process ends ([ADR 0006](./0006-the-owners-labels-remove-the-stack-of-a-killed-process.md)).
3. The package takes no lease for the build. Processes that build at the same time share the work, because BuildKit runs equal steps once.
4. A service with no `build` that names the image of a service with one runs the built image, as in Compose.
5. The build stops when the last start that waits for it leaves, and that start waits for its end. Otherwise the build could make an image after the owner ended.
6. The build is the stack's own job. `DockerTestbed.image()` of `@zukhruf/testing` skips a build when the tag exists, so it fits a tag that holds the hash of its inputs and not a working tree (#9672).

## Considered Options

- **One tag for all processes, as in the first version.** Another process that builds a changed tree moves the tag, and the next stack of the first process runs the wrong image.
- **One tag, and the stacks run the id of the image.** An engine with the containerd image store deletes an image when its last tag moves, so the start fails with "pull access denied for sha256".
- **A lease of `@zukhruf/docker-lease` around the build, as in the first version.** It asks the caller for one more image and saves no time. `DockerTestbed.image()` needs one, because its caller pulls the base image itself before the build (#9656). Compose leaves that pull to BuildKit.
- **`docker compose up --build` in each start.** Each test pays for a build.

## Consequences

- A build argument that reads a variable takes the value of the first start.
- No image stays on the engine. The next process builds from the cache of BuildKit, which stays.

## Confirmation

Measured on 2026-12-24 with Compose 5.6.1 and Engine 29.9.3, on an image with a step that waits 4 s and writes 200 MB of random data. One build with nothing cached took 10.1 s. Six at the same time, each under its own tag and with no lease, took 8.3 s, and all six images had the same random data, so the step ran once. Not measured: a large base image that the engine does not have yet.

Probed on the same day and engine (overlayfs of containerd). One tag was built twice with other content: after the second build, `docker image inspect` of the first id gave "No such image", and a stack with that id did not start. Two tags were then built from two contents, with a label on each build: `up --wait --no-build` ran each with its own content. That the reaper of an owner removes such an image is documented by `@zukhruf/docker-reaper` and was not probed here.
