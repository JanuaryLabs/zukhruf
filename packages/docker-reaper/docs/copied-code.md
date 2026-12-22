# Copied code

A fix here goes into each place below, and the commit names the files.

| Here                                                                                                                                       | The same in                                       | Why it is a copy                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `engine`, `CHILD_VARIABLES`, `owner` and the relay in `src/docker-owner.test.ts`. The relay here keeps back what has a marker, and cuts it | `packages/docker-lease/src/docker-leases.test.ts` | Test helpers stay copied ([root ADR 0001](../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md)) |
