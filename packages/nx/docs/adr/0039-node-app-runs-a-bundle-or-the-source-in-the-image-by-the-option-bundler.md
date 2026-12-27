# node-app runs a bundle or the source in the image, by the option bundler

Amended on 2026-12-26 (#10195) for one reason in the considered option "A switch that moves the dependencies, or logs `lint --fix` as the whole step": since d2c054570, `--fix` writes the range that the bundled library declares, so for `pretty-ms` in the measurement of 2026-12-24 it writes 10.0.0 and not 9.3.1. When it finds no version that every bundled library accepts, it writes nothing and the rule names them. The option stays rejected for its other reasons: `--fix` removes nothing, and the generator cannot know which npm packages were there only for a library (decision 4).

Superseded in part on 2026-12-27 (#11645) by [ADR 0043](./0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md): `serve` runs the app in the stack, and a switch of `--bundler` also moves the service of the app in `compose.yml` (decision 3). With `esbuild`, the stage `build` starts from a stage `source`, and so does `watch`, which a laptop runs (decision 6).

Status, 2026-12-28 (#11683): with `esbuild`, the first stage is `base`, `node:lts-alpine` with the `HEALTHCHECK`. `runtime` starts from it, and `manifests` too, so `watch` has the check through `source`. [ADR 0043](./0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md) gives the service of the app the times of a health check, and without a check in the stage that a laptop runs, `docker compose up --wait` stopped with "has no healthcheck configured". One stage holds it because a second copy in `watch` would drift. With `none` a laptop runs `runtime` itself, which had the check already, and that stage keeps it: it starts from `RUNTIME` and not from a stage of Node. Of the lines that the consequences call a second copy, the check is now one text, `healthcheckLines` of `server-build/build-stages.ts`. The migration `add-healthcheck-to-watch-stage` brings it to an existing app.

Status: Accepted 2026-12-24 (backlog #10000).

Decision-makers: Ezz, who chose `--bundler=esbuild|none` with `esbuild` as the default (2026-12-24); the session of #10000, on the switch, the Dockerfile of `none` and what `@nx/node` gets.

`serve` and the generated tests run `src/server.ts` with Node. Only the image ran something else: one esbuild bundle. A server on Node with type stripping needs no bundle, and semantic-layer is the first backend whose image runs its source (36 tests on Node and on Bun). Existing apps keep the bundle, so both must be there to choose.

"Server build" is how the image gets the server's code: the `build` target of the app, its default in `nx.json`, the root packages it needs, what the app declares for a workspace package, and the Dockerfile. Each one is a folder of `src/generators/node-app/server-build/` that implements `ServerBuild`.

## Decision

1. **`--bundler` is `esbuild` or `none`.** The schema has no default and no prompt, because `nx g` gives a schema default to a second run as if the person had asked for it. A new app gets `esbuild`, whose files are the same as before the option.
2. **The executor of the `build` target says which one an app has.** Without the option, `node-app` run again, `pair` and `prisma` read it there and keep it; `auth` needs none. An executor that no server build has, or no `build`, stops them, and the message names `node-app <root> --bundler=esbuild|none`.
3. **`--bundler` with the other value switches the app.** It replaces the `build` target as a whole and writes the Dockerfile, and changes nothing else of the app. `--port` keeps the app's value and warns instead, for a reason that does not hold here: the port is in five places, one of them the untracked `.env`, so the generator cannot move it whole. The server build is in two, and `node-app` writes both. The value that the app already has replaces nothing, so a person's change of `build` stays.
4. **The app declares its workspace packages by its server build.** A bundle inlines a workspace package and leaves its npm packages external, so the app declares those. With `none` the app declares the package, as `*`. A switch does not move them: the generator cannot know which npm packages were there only for a library. It logs `nx run <app>:lint`, whose `manifest/dependency-checks` names what is missing.
5. **The `build` of `none` is `nx:noop` after `^build`**, with the `production` inputs. It stays because the image builds the workspace packages through it. It also makes `manifest/dependency-checks` strict: the image installs without `devDependencies`, and only in a project with a `build` does the rule refuse a package that the source loads and that only `devDependencies` lists (#7975). It has `syncGenerators: []`: `react-app` puts the Tailwind sync on the `build` default of `nx.json`, and only the executor-keyed default of esbuild kept it off a backend. Nx lets the value of the project win (`nx show project` gave the Tailwind generator without the key and an empty list with it).
6. **The image of `none`** has the stages `manifests`, `dependencies` and `build` of the bundle's image (`server-build/build-stages.ts`), and a last stage of its own. That stage runs on the build argument `RUNTIME`, `node:lts-alpine` when it is not given, as the user 1000, which the images of Node and of Bun have under two names. It takes every built package with one line, `COPY --parents --exclude=**/node_modules /workspace/./**/dist`, so a package outside `packages/` needs no line of its own. `.dockerignore` keeps `dist` out of the context, so each `dist` there was built for this image. The command has no `--enable-source-maps`, because the lines of the source are the lines that run.
7. **`@nx/node` gets the bundler `tsc` for `none`**, because it has no `none`.
8. **`@nx/node` gets the linter `none`, for both.** `node-app` writes `eslint.config.mjs` itself, and the output on a new app is the same. With `eslint`, in an installed workspace whose root has a `lint` target ([ADR 0035](./0035-the-workspace-root-is-a-project-that-lints-the-files-no-other-project-holds.md)), the linter of Nx takes the workspace for a single project: it wrote `eslint.base.config.mjs` and a second `baseConfig` import into the config of every other project, which then did not load.

## Measured on 2026-12-24

What each bundler of `@nx/node` 24.1.1 leaves for two apps, against a workspace after `init`:

|                         | `tsc`                                                                                                   | `esbuild`                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Root packages           | none that `node-app` does not want                                                                      | `esbuild`, `@nx/esbuild`, `tsx`                                   |
| `targetDefaults`        | none                                                                                                    | `@nx/esbuild:esbuild`                                             |
| `plugins`               | a second `@nx/js/typescript`, or a line in its `include`                                                | `@nx/js/tsx`                                                      |
| Files of the app        | two compiler options in `tsconfig.app.json`, which `node-app` writes whole                              | none                                                              |
| Our clean-up for `none` | none: `node-app` puts back the `plugins` from before `@nx/node`, which it needs for `@nx/js/tsx` anyway | two names of residue, and the default, unless it was there before |

The image, in MB (`docker image inspect`, linux/amd64, images of `e2e:image`). "Small" is a node-app that imports one library, "whole" has a web app, Prisma and sign-in:

|       | `esbuild` | `none` | `none` on `oven/bun:alpine` |
| ----- | --------- | ------ | --------------------------- |
| Small | 271       | 272    | 262                         |
| Whole | 412       | 416    | 406                         |

`lint --fix` after a switch, in a generated and installed workspace with a db package and a library:

- To `none`, it added the two workspace packages, at their versions and not as `*`, and kept the npm packages of the bundle.
- To `esbuild`, it added npm packages of the workspace packages and kept the workspace packages. It added `pretty-ms` 9.3.1, the version at the root of `node_modules`, where the library declares 10.0.0.
- Both ways, `lint`, `typecheck` and `test` of the app passed after it.

## Considered Options

- **`none` as the only one.** REJECTED. Ezz: "today's behavior should be choosable as well".
- **A switch that keeps the app and warns, as `--port` does.** REJECTED (decision 3).
- **A switch that moves the dependencies, or logs `lint --fix` as the whole step.** REJECTED (decision 4 and the measurement): `--fix` removes nothing and can write another version than the library declares.
- **The bundler `esbuild` for `none`.** REJECTED. It needs more clean-up of our own (the first table).
- **`copy-workspace-modules` and `prune-lockfile` of `@nx/js` for `none`.** REJECTED. They made the whole image 696 MB against 413 MB, and stop on an app whose library needs another version of a package than the root (#10017).
- **One Dockerfile template with slots or flags.** REJECTED. The two differ in the first lines, the last stage, the user and the command. They share the text of the first three stages, and each keeps its last stage.
- **`COPY` of `packages/*/dist` and of the web app by name.** REJECTED. It misses a package in another workspace folder.
- **`RUNTIME` as an option of the generator.** REJECTED. `docker build --build-arg RUNTIME=…` is there already.

## Consequences

- The build of the image checks no types with `none`: `nx:noop` runs no compiler, where `@nx/esbuild:esbuild` runs `tsc` first. The `typecheck` target does.
- The image of `none` holds the test files under `src`.
- After a switch to `none`, the root keeps `esbuild`, `@nx/esbuild`, the `allowScripts` entry and the `@nx/esbuild:esbuild` default, because another app can use them. The README names them.
- The last stages of the two Dockerfiles are a second copy of the `ENV`, `EXPOSE` and `HEALTHCHECK` lines. A fix in `server-build/esbuild/dockerfile.ts` goes into `server-build/none/dockerfile.ts` too, and a third server build takes them out.
- Existing apps need no migration.
- `e2e:image` ([ADR 0020](./0020-two-nightly-checks-run-the-generated-workspace-and-compare-an-upgraded-one-with-a-fresh-one.md)) builds and runs the images of `esbuild`, of `none` on Node and of `none` on Bun.
