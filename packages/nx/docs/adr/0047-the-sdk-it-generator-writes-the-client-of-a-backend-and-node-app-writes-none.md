# The sdk-it generator writes the client of a backend, and node-app writes none

Tests changed on 2026-12-30 (#11966): the tests that a new backend has no `sdk-it`, and that `node-app` run again gives no client to a backend that has none, are deleted. In the test of `sdk-it`, the second run stays for `--bundler=none` only, and one pair of orders stays: `sdk-it` first, and `sdk-it` last. The others stay.

Status: Accepted 2026-12-29 (backlog #5280).

Decision-makers: Ezz, on 2026-12-29. He chose to take the client out of `node-app`, asked for a generator of its own in place of a part of `pair`, and gave it the name `sdk-it`.

`node-app` gave each backend a generated client ([ADR 0010](./0010-the-app-generators-move-here-and-call-the-generators-of-nx.md)): two config files, a client package, a workspace, three root packages and lines in five root files. Only a consumer that imports the client uses them. The web app of Meddit reads the committed OpenAPI document instead, and semantic-layer has no web app, so each removed the client by hand (#10124, #5280). A second run of `node-app` adds what is missing ([ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md), decision 4), so it brought the client back.

## Decision

**The generator `sdk-it` adds the client to a node-app. `node-app` writes nothing of it, and `pair` runs `sdk-it` for a backend that has no client.**

1. `node-app` writes a plain health route and no `@sdk-it/*` package. A second run adds no client and removes none: the COPY lines of the Dockerfile follow the `workspaces` of the root.
2. `sdk-it` takes the project root of a node-app and writes all parts of the client. It writes the Dockerfile again, with the web app that `pair` put in it.
3. The health route of `node-app` becomes one that sdk-it reads, and the backend gets `@sdk-it/hono`. A route that a person changed stays, and the backend gets no `@sdk-it/hono`, because `manifest/dependency-checks` refuses a dependency that no file imports.
4. `build-deps` has two users: the client's `sdk` ([ADR 0021](./0021-the-sdk-it-client-depends-on-its-backend-and-runs-after-the-builds-of-the-backends-dependencies.md)), and the stage `watch` of the Dockerfile of `--bundler=esbuild` ([ADR 0043](./0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md)). So `node-app` writes it with `--bundler=esbuild` and not with `none`, and `sdk-it` adds it when it is missing.
5. `init` keeps two rules that name the client: `**/.sdk-it` in the ESLint `ignores`, and `^sdk` in the target defaults. Neither does anything in a repo with no client ([ADR 0019](./0019-a-task-that-reads-generated-code-runs-its-generator-first-and-hashes-its-output.md)).
6. No migration removes a client. A generator cannot see each consumer of a package, so a repo that has a client keeps it.

## Considered Options

- **An option of `node-app`, such as `--client`.** Not selected. Its default is wrong for one of the two kinds of backend, and a second run would need the answer again.
- **The client as a part of `pair`.** Not selected. No consumer but a web app could then get a client, such as an Expo app or another service.
- **The client stays in `node-app`, and a second run looks for signs that a person removed it.** Not selected. A new backend with no consumer would still get one.

## Consequences

- A backend with a web app needs no other command than before: `pair` writes the client.
- `pair` returns an install task when it writes a client, and none when the backend has one.
- A generated `.dockerignore` can have no line of `.sdk-it`, so the generators know the file by `**/test-cpu.jsonl` too.
- The comments of `app.ts` and the ignore lines of `init` that name sdk-it stay in the repos that have them. They are accepted rows of the baselines test ([ADR 0040](./0040-a-test-compares-the-migrated-workspace-of-an-old-release-with-a-fresh-one-and-the-generators-keep-one-order-of-plugins.md)).

## Confirmation

- `src/generators/node-app/generator.test.ts`: a new backend has `sdk-it` in no path and no text but the ESLint `ignores`; `node-app` run again keeps the client of a backend that has one, and gives none to one that has none.
- `src/generators/sdk-it/generator.test.ts`: a second run changes nothing with each `--bundler`; `prisma` and `auth` before or after `sdk-it` give the same files; sdk-it 0.53.43 generates the client of a new backend.
- `src/generators/pair/generator.test.ts`: `pair` on a backend with no client writes the one of `sdk-it`.
