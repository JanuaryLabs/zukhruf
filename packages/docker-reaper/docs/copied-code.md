# Copied code

A fix here goes into each place below, and the commit names the files.

| Here                                                                             | The same in                                                                                               | Why it is a copy                                                                                                                        |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `idlePort` with its `RefCount` in `src/docker-owner.ts`                          | `idlePort` in `packages/docker-lease/src/docker-leases.ts` and in `packages/docker/src/testing/reaper.ts` | Three places since 2026-12-22, so the Rule of Three asks for one home in `@zukhruf/async` before this package is public (backlog #5785) |
| `engine`, `CHILD_VARIABLES`, `owner` and the relay in `src/docker-owner.test.ts` | `packages/docker-lease/src/docker-leases.test.ts`                                                         | Test helpers stay copied ([root ADR 0001](../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md))                             |
