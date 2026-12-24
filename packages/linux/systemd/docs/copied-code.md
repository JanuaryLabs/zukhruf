# Code copied in this package

The Rule of Three counts places, not packages. A fix in one copy goes into each other copy, and the commit names the files.

## The image of a test server under a tag that hashes its recipe (test helper)

**`serverImage` in `packages/testing/src/databases/sqlserver.ts` → `OidcIssuer.image` in `packages/testing/src/oidc/oidc-issuer.ts` → `machineImage` in `packages/linux/systemd/src/manager.test.ts`.**
Each one reads a Dockerfile, hashes it, pulls the base and builds through `testbed.image()` under `<name>:<hash>`, with the first 12 characters of a SHA-256. A new recipe thus gives a new tag, because `testbed.image()` never builds a tag that the engine has. What differs:

| Place             | What the hash covers                                    | The base images that it pulls                            | Platform                               |
| ----------------- | ------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------- |
| `sqlserver.ts`    | The Dockerfile                                          | The one of the `FROM` line                               | Gives one to the pull and to the build |
| `oidc-issuer.ts`  | The path and the text of each file of the build context | The one of the `FROM` line                               | None                                   |
| `manager.test.ts` | The Dockerfile and its build arguments                  | The two that the build arguments name, `BASE` and `NODE` | None                                   |

This is the third place, so the rule asks for one home. `@zukhruf/testing` held a peer's uncommitted work on 2026-12-24, so the extraction is a change of its own (backlog #10279). Until then, mirror every fix in all three and name the three files in the commit.

## The start of the machine of a test (test)

**`src/manager.test.ts`: the arrange step of "a program that asks its user manager for the Version gets the one that systemctl --version of the same machine prints" → the arrange step of "a program that asks its user manager for the Version with no XDG_RUNTIME_DIR gets an ExitError, because systemctl cannot reach that manager".**
Both start the machine, wait until its user manager runs and install the built package. The second uses only the Debian machine. Mirror a fix in both; a third test that starts the machine moves the start into `src/testing`.
