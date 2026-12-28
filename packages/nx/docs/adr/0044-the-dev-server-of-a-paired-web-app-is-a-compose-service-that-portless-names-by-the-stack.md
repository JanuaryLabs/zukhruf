# The dev server of a paired web app is a Compose service that portless names by the stack

Status: Accepted 2026-12-28 by Ezz (backlog #11705).

2026-12-28, later: decisions 6 and 8 kept the old name `<app>.<scope>` for a web app with no backend and for a backend. Asked about these two, Ezz said: "no backward compatibility". So a web app with no backend has no `portless` target until `pair` gives it one. A backend alone has `portless compose up --build --watch <backend>`. `pair` takes that target away, because it would move the port that `/api` of the web app goes to. No generated file names an app by the scope. This replaces decisions 6 and 8.

## Context

The `portless` target of a web app was `portless --name <app>.<scope> -- nx run <project>:dev`. Two repos of one npm scope got one address, `https://web.acme.localhost`, and the `ALLOWED_ORIGINS` of each backend trusted that same name. A committed name cannot tell two clones apart, and the name and the trusted origin were written in two places.

A stack has a name already: the project name of Compose, which is the folder name by default ([ADR 0043](./0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md)). portless 0.19.0 has `portless compose up`, which gives each service that publishes an HTTP port the address `https://<service>.<Compose project>.localhost`. On the first proposal, a bin of this package, Ezz said: "portless latest have native support for compose". On the unproven points of the service he asked to prove what needs proving now, and after the proofs he chose "Web as a Compose service".

## Decision

1. **`pair` writes the dev server of the web app into `compose.yml` as a service with the name of its folder**, and keeps a service that is there. It builds the stage `source` of the backend's `Dockerfile`, which both server builds have, and sends `/api` to the service of the backend. Its profile is in no `.env`, so only its target starts it. It turns the health check of that stage off, which asks for the backend.
2. **The `portless` target of the web app is `portless compose up --build --watch <service>`**, with the sync generator of Tailwind, because a container cannot apply a sync. `pair` writes it, and keeps a target that is there.
3. **The service mounts the folder of the web app and the `src` of each package.** `ui-package` and `library` add the line of a new package. The db package gets none: the container generates the Prisma client into its `src` as root, and the host could not write it again.
4. **A change of `package-lock.json` builds the image again**, so a new npm package needs no restart.
5. **`auth --web` writes `https://<service>.${COMPOSE_PROJECT_NAME}.localhost` into `ALLOWED_ORIGINS`**, and Compose fills the name in. So the address and the trusted origin come from one source. A backend whose `serve` runs on the host reads the variable as plain text, so it gets a next step instead.
6. Replaced on 2026-12-28, see the status. It was: a web app with no backend keeps `portless --name <app>.<scope>`.
7. **`telemetry-mcp` has the label `portless.enable: 'false'`**, because `portless compose` moves the port of each service that it routes, and `.mcp.json` names this one.
8. Replaced on 2026-12-28, see the status. It was: the `portless` target of a backend stays `portless --name <app>.<scope>`, because under `portless compose` its `<NAME>_PORT` answers nothing.
9. **The `vite.config.ts` of a web app reads the condition `@<scope>/source`** before the conditions of Vite. A `library` exports its source under it, and the container has no `dist`, so the import failed with HTTP 500.
10. **The `portless` target of a backend alone is its `serve` through portless**: `docker compose … up …` becomes `portless compose … up …`, with the same services, flags, options and `dependsOn`. A backend whose `serve` runs on the host gets no target, because `portless compose` names only a service. One whose `serve` is more than one plain `docker compose … up`, such as with a flag of `docker`, a variable before it or a second command after it, gets none either, and the migration prints the one to write by hand. A paired backend never has one, also when its web app has the target of a person or no service.
11. **`vite.config.ts` has nothing for portless.** It had a port, a host and a socket for a dev server that portless starts, and no target does that now.
12. **The migration `name-web-by-stack` brings an older workspace to all of this**, through the writers of the generators. A text that a person changed stays, with one next step.

13. **The command of the service names the port that the service publishes**, `--port 5173`, so a person can change the port in `vite.config.ts`.
14. **Each writer of a `portless` target writes the settings of the proxy into `nx.json`**, `targetDefaults.portless`. The migration removes them only when no `portless` target is left and they are as the generators wrote them.

## Considered Options

- **A bin of this package, `zukhruf-portless`, that reads the project name of Compose and calls `portless --name`.** Not selected by Ezz. It worked in the probe. Cost: about 30 lines of code of our own to maintain, around a tool that has the feature.
- **A committed name, `COMPOSE_PROJECT_NAME` in the root `.env`.** Not selected. Cost: one line, but two clones that copy `.env.example` share containers and a database, and `cmd` does not expand the variable in the target.
- **A mount of `./packages`, or of the whole workspace with a volume on `node_modules`.** Not selected: the container leaves files of root in `packages/db`, and commands on the host then fail with `EACCES`.
- **`develop.watch` with `action: sync` for the packages.** Not selected: a page got the first save of a package and none after it.

## Consequences

- Two repos of one scope, and two clones in two folders, have two addresses.
- The target of the web app does not start the backend, so `/api` needs its `serve`. There is no `depends_on`: portless would then move `<NAME>_PORT`. While `serve` runs, portless names the backend too.
- When the `serve` of a backend alone starts more services, its `portless` target moves the published HTTP port of each one, unless the service has the label `portless.enable: 'false'`.
- The sign-in links of a backend alone use `BETTER_AUTH_URL`, `http://localhost:<NAME>_PORT`, which answers nothing while its `portless` target runs. The README says what to do.
- The released migration `add-local-telemetry` calls the `addTelemetry` of today, so it writes the label `portless.enable: 'false'` too, which it did not at its release. This is accepted: each repo ends with the same label after `name-web-by-stack`.
- Each package needs its mount line. A package with none loses its saves with no message.
- While the `portless` target of a backend alone runs, the backend answers at its https address and not on `<NAME>_PORT`. So a process of the host that names the port, such as the dev server of a web app, needs `serve`.
- The address of each app changes at the move, when the folder has another name than the scope.
- A folder whose name has an underscore or ends in a hyphen gives an address that is not the trusted origin, so sign-in answers 403. `auth` names the fix, `name:` in `compose.yml`, and a clone in such a folder gets no hint unless the line is committed.
- A laptop needs Docker for the `portless` target of a paired web app. `nx run <web>:dev` still runs on the host.
- Not proven: file events through the mount on macOS, Windows, and the bind to port 443. On Windows, Docker sends file events only for files in the Linux file system of WSL 2.
- Two web apps with one backend were not run.

## Confirmation

Runs of 2026-12-28 on Linux with portless 0.19.0, Compose 5.6.1 and the proxy on port 18443, in a workspace of these generators:

- `https://web.<folder>.localhost` answered 200. Sign-up and sign-in answered 200 from that origin and 403 from a foreign one.
- A save in the web app and one in the UI package reached the page in 1 to 4 ms.
- `npm install <package>` built the image again and started the container in about 90 s, with no command. The watch of the web target left the backend alone.
- The backend kept its `BACKEND_PORT` while the web target ran, and portless gave it a route that answered, so it has no label. While the `portless` target of the backend runs too, in a folder with the name of the scope, the web target prints that this route is taken, and both pages work.
- `portless compose up --build --watch backend` moved the backend from port 21751 to 14810. `/api` of the dev server on the host then answered 502. A paired backend therefore has no target of its own (decision 10).
- The migration `name-web-by-stack` ran over a workspace of the published 0.8.857, in a folder with another name than its scope. The web app then answered 200 at `https://web.<folder>.localhost`, sign-up and sign-in answered 200 from it and 403 from the old address, and a save in the web app, in `packages/ui` and in a `library` reached the page in 1 to 4 ms. While `serve` ran, the backend answered at `https://backend.<folder>.localhost` too. A second run changed no file.
- `portless compose up --build --watch <backend>` named a backend alone by the stack and answered 200, a save in its source arrived, and its `<NAME>_PORT` answered nothing.
- After the review, the web app without the `PORTLESS_URL` lines, in a folder `pcfix`: with the web target alone, the page answered 200, its `/api` 502 and `https://backend.pcfix.localhost` 404. `serve`, started after it, gave the backend its name, and it answered 200 there and on its `<NAME>_PORT`. Sign-up and sign-in answered 200, and a save in the web app, in `packages/ui` and in a `library` reached the page through the proxy with no reload.
- The mounts, the folder names and the two other designs were run before (`~/.claude/scratch/research/portless-design-a-proofs-2026-12.md` and `portless-name-one-source-2026-12.md`).
