# An image's build context is a folder named `<name>.image/`, and a program of its own

Status: Accepted 2026-12-22 (zukhruf #9552). Ezz ruled that the build context of an image is "a concept of the policy, not a dodge".

`@zukhruf/testing/oidc` builds the image of its OIDC issuer on the engine from files of the package: a Dockerfile, the image's own manifest and lockfile (oidc-provider, jose, selfsigned and undici, installed by `npm ci` in the image) and the program that the image runs. The build of the package copies them into `dist`, so a compose file builds the same image from the installed package. As inputs of `build`, `island/dependency-checks` read the program's imports as the package's and reported jose and undici missing from its dependencies. The program also reads its environment and prints, which `island/no-process-env` and `island/no-console` report in an island's `.ts` file. The first build gave the files a target of their own, outside the inputs of `build`, only to get past the check.

The files are not the package's code. The program runs in the image, as a script or an eval runs as a program of its own, and the image installs what it imports from the context's own manifest. So a build context is a concept of the policy: a folder `<name>.image/` that holds its `Dockerfile` and what the image needs (`IMAGES` of `src/files.ts`). `dependencyPolicy()` ignores `{projectRoot}/**/*.image/**`, as it ignores tests and build-time files, and the library rules of `island/recommended` skip it, as they skip `scripts/`, `eval/`, `bench/` and `e2e/`. The ports rules (`island/no-generic-port`, `island/no-explicit-any`) still apply, as they do to those folders.

## Considered Options

- **A target of its own that copies the files, outside the inputs of `build`.** The check passes only because it cannot see the files: a new file in the folder must be named in that target too, and the package's own build no longer says what it ships.
- **An ignore list that a host passes to `dependencyPolicy()`.** The policy takes no files of a host to ignore (ADR 0021): a file that never ships as code is a concept of the package.
- **A folder name such as `docker/`.** A package can have several images, and a folder per image named for the image keeps each context apart, so one image's build never reads another's files.

## Consequences

A package names each build context `<name>.image/` and copies the folder into its build at the same path; its imports are declared in a manifest inside the folder, which is not named `package.json`, because `island/dependency-checks` reads each `package.json` of a project as a manifest of the project. `@zukhruf/testing` holds `src/oidc/issuer.image/` and `src/databases/sqlserver-full-text-search.image/`, and its `build` copies every `src/**/*.image/**` into `dist`.
