# A SQL Server runs one image: SQL Server 2025 CU11 by digest, with Full-Text Search, as Express

Tests changed on 2026-12-29 (#11961): `sqlserver-full-text-search.integration.test.ts` is deleted. No test shows any more that a second start builds no image. The keyword tests of `@zukhruf/retrieval` run `CONTAINSTABLE` on a server of this image.

Amended on 2026-12-24 (#9906) for decision 6: the action `.github/actions/sqlserver-image` builds the image ahead, for this repository's `check-and-test.yml` (which was `ci.yml`) and for the other repositories. It uses the engine's own builder and not `docker/build-push-action`, with the same GitHub Actions cache, scope and tag ([ADR 0018 of the repository](../../../../docs/adr/0018-a-repository-composes-its-ci-from-actions-and-the-test-machines-come-from-a-plan.md)).

Amended on 2026-12-22 (#9552): the Dockerfile moved to `src/databases/sqlserver-full-text-search.image/Dockerfile`, the build context of the image, and the build copies it to `dist/databases/sqlserver-full-text-search.image/Dockerfile`: every image of the package is a folder `<name>.image/` (ADR 0059). Its text did not change, so neither did the tag. The paths below are kept as written.

Amended on 2026-12-11 (#7853): the retry on `ELOGIN` in `#ping` has a test again, with no image of its own. `src/databases/sqlserver-readiness.integration.test.ts` holds the readiness's follow of the logs through `EngineProxy`, gives sa another password with `sqlcmd` once the server is ready, and gives it back after the server refused the readiness's login; `start()` must resolve. The Consequences line that says the retry has no test is history.

Status: Accepted 2026-12-10. Decided by Ezz's plan "SQL Server, fixed at the root" (step 5, one image), from the measurement of step 4 (`~/.claude/scratch/research/sqlserver-test-server-measurement.md`). It supersedes the `image` and `fullTextSearch` options of `SqlServer` and the export `SQL_SERVER_FULL_IMAGE` ([ADR 0027](./0027-a-sql-server-with-full-text-search-runs-an-image-that-the-fixture-builds-on-the-engine-from-the-plain-image.md), [ADR 0020](./0020-a-reaper-container-removes-a-runs-engine-objects-when-the-attach-that-holds-it-closes-and-recovery-keeps-the-local-records.md) item 8).

Amended on 2026-12-24 (#8854, #9906): decision 6 moved to the action `.github/actions/sqlserver-image`, which each repository can call. It builds with the engine's own builder and the GitHub Actions cache, and without the cache when that build fails or takes over five minutes.

`SqlServer` ran the floating tag `mcr.microsoft.com/mssql/server:2022-latest` by default. A test could name another image with `image`, and get Full-Text Search with `fullTextSearch: true`, an image that the fixture built on the engine from `image` (ADR 0027). Thus each engine ran up to four SQL Server images at once: `2022-latest`, `2025-latest`, and the Full-Text Search build of each. Each image is a request of its own, so a shared server of its own (ADR 0019), and the servers loaded one engine together. The facts:

- **A floating tag changes under a cached result.** A shared server's fingerprint hashes its request, and the request named the tag, not the image the tag pointed to. After a new `2022-latest`, a test that Nx replayed from its cache had passed on the old server (#6687).
- **The build ran `apt-get` at test time.** The Full-Text Search build downloads `mssql-server-fts` from `packages.microsoft.com`, and it failed while an Ubuntu mirror was mid-sync (#5826). On a cold CI runner, the build took the first Full-Text Search test past its time limit (#6800).
- **Production is SQL Server 2025 and Azure SQL.** Plan step 1 narrows every package to those servers. A 2022 server in the tests proves a server no package supports.
- **Express holds the load.** The measurement of step 4 ran a burst of 60 units (300 sessions held at once) on SQL Server 2025 CU11 (`17.0.5065.9`, digest `sha256:05644dad…`): 0 failures on Express and on Developer, in 3 runs of each cell, also with 4 real CPUs (`--cpuset-cpus=0-3`), where both run 4 schedulers and 512 workers and perform the same. Step 4's rule takes Developer only when it has fewer failures, so Express stays (`MSSQL_PID=Express`). At the fixture's 2 GiB tmpfs, one server held 120 units with 0 failures.

## Decision

Every `SqlServer` runs one image: SQL Server 2025 CU11, `mcr.microsoft.com/mssql/server:2025-CU11-ubuntu-24.04@sha256:05644dad1266ca3d445d1e8f6d2ebb9a6a03df9a39376e0f7b48917356dca9d9`, with Full-Text Search, as Express.

1. **The Dockerfile holds the image.** `src/databases/sqlserver-full-text-search.Dockerfile` names the base by digest in its `FROM`, and installs the `mssql-server-fts` of that base's version, `17.0.5065.9` (the label `com.microsoft.version` of the digest), from the repository `mssql-server-2025`. It takes no build arguments. A new digest changes the `FROM` line and the version beside it.
2. **The tag is the hash of the Dockerfile.** The built image is `zukhruf-testing-sqlserver-fts:<the first 12 hex digits of the SHA-256 of the Dockerfile>`. The digest is in the Dockerfile, so a new digest gives a new tag. The tag is the `Image` of the request, so it gives a new fingerprint and a new shared server (ADR 0019, #6687). The handle's `image` is that tag.
3. **A build pulls its base first, and only a build.** The fixture inspects the tag (`DockerTestbed.image`, ADR 0027) and builds only when the engine has none. The build pulls no image (`@zukhruf/docker` ADR 0016), so the fixture pulls the base for `linux/amd64` right before each build; an inspect does not decide that pull, because the containerd store answers it without the content (ADR 0027). A digest names one image, so the pull of every acquisition that ADR 0027 decision 3 made for a tag that moves goes, and an acquisition on an engine that has the tag makes no registry call.
4. **The readiness always checks Full-Text Search.** `FULLTEXTSERVICEPROPERTY('IsFullTextInstalled')` must be 1 after the `SELECT 1` of every readiness check (ADR 0027 decision 4).
5. **No options choose the image.** `SqlServerOptions` is `DatabaseOptions` without `image`, so `new SqlServer({ image })` and `fullTextSearch` do not compile. `SQL_SERVER_FULL_IMAGE` is gone. Hosts drop the options and the export.
6. **CI builds the image with the GitHub Actions cache.** The test job of `.github/workflows/ci.yml` runs `docker/build-push-action` with `cache-from` and `cache-to` `type=gha`, scope `sqlserver-fts-<hashFiles of the Dockerfile>`, `load: true`, and the fixture's tag, which a shell step computes with `sha256sum … | cut -c1-12`. The fixture then finds the tag and builds nothing. The key on paper: BuildKit keys the `RUN` step by its parent, the base by digest, and its command, and the scope is the hash of the Dockerfile, which holds both, so the cache hits only for the same digest and the same recipe. A CI run proves it.

## Considered Options

- **Keep `image` and `fullTextSearch`, and change the defaults.** Each option a host sets is another request, so another shared server on the engine, the load that #6928 and #7394 showed. A test of Full-Text Search on an image without it proves nothing a host ships.
- **The digest as a build argument, and in the tag beside the version** (the brief's first form). The tag then needs the version from the label of the pulled base, so every acquisition pulls or inspects the base before it can name the tag, and CI must pass the same digest and version as build arguments. With the digest in the Dockerfile, one file is the recipe, the tag and the cache key, for the fixture and for CI alike.
- **A label of the request with the digest.** The fingerprint would change, but the built tag would not: an engine with the tag of an older base would run it under the new label.
- **Developer edition.** It tied with Express on failures in the measurement, and step 4's rule keeps Express on a tie.
- **A prebuilt image in a registry.** Rejected in ADR 0027 (a second release path, a license reading); the CI cache gives the cold runner its image without one.

## Consequences

- A test that chose an image, or that needed a server without Full-Text Search, has no form now. schema-drift's "on a server without Full-Text Search, apply rejects with 7609" went. Of this package's tests, the 2022 rows of the Full-Text Search tests went, with the test of a base with no `mssql-server-fts` package and the test of a moved tag, and the two rows of `signal.integration.test.ts` that held the pull of a busybox base.
- The readiness test of #7358 (a server that refuses sa after its ready line) built its image `FROM SQL_SERVER_FULL_IMAGE` and ran it through `image`. With no option to run another image, it went; the retry on `ELOGIN` in `#ping` has no test of its own now.
- On an arm64 engine every `SqlServer` runs 2025 under emulation, which crashes at start about once in 41 starts (#5469). Only the tests that pass `SqlServer.emulation()` as `skip` skip there.
- The tag holds no version. A tag of the old form (`<version>-<hash>`) stays on an engine until someone removes it.
- The CI step and the fixture both form the tag. If one changes alone, the fixture builds the image again in the test, as before this ADR, and the step's time is lost; no test fails.
- Hosts (elt, deepagents, datahub) drop `image`, `fullTextSearch` and `SQL_SERVER_FULL_IMAGE` when they take this release.

## Confirmation

`sqlserver-full-text-search.integration.test.ts` proves the server: Full-Text Search is installed and the server is `17.0.5065.9`; `CONTAINSTABLE` ranks the matching keys; `VECTOR` and `VECTOR_DISTANCE` work beside it; and a second start runs the built image, tagged with the hash of the Dockerfile, and builds none. A test of two digests giving two fingerprints is not reachable from the package's surface: the digest is no input of `SqlServer`, and the fixture reads the Dockerfile through `fs`, so no test can swap it. The chain is digest in the Dockerfile, the hash of the Dockerfile in the tag (asserted), and the tag in the request that the fingerprint hashes (ADR 0019).
