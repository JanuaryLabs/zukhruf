# The stack is a Docker primitive that joins containers and knows no database

Status: Accepted 2026-12-24 (backlog #6585, #9618, #9679).

Decision-makers: Ezz, on 2026-12-24: "compose stack is not just testing primitives. it is more like docker package in that sense", and the choice "take them out" for the databases. The rest is the zukhruf session of that day.

The first version, in semantic-layer, takes shared SQL Servers of `@zukhruf/testing`, makes a database of each for every start, and gives the test a handle to them. That has three effects. The package can only live beside or above `@zukhruf/testing`. Postgres needs new code in the stack. And each test can read and write the app's own database.

## Decision

1. The package has the layer `std:base`, as `@zukhruf/docker`, `@zukhruf/docker-lease` and `@zukhruf/docker-reaper` have. Its shipped code does not import `@zukhruf/testing`.
2. `start({ containers })` takes a name in the stack and the id of a container outside it. The stack connects the container to its network with that name as the alias, before a service starts.
3. The caller makes a database, passes its settings as `variables`, and drops it after the stack is down.
4. The stack disconnects a joined container at its disposal. It never starts, stops or removes one.

## Considered Options

- **Databases as an option of the stack, as in the first version.** The three effects above.
- **An area of `@zukhruf/testing`.** Tools that are no tests run a stack too, such as the API scanners of meddit.
- **Wait for the split of `@zukhruf/testing` (#9618).** The stack needs nothing of `@zukhruf/testing`, so the split changes nothing for it.

## Consequences

- Each database server joins the same way, with no code of its own.
- Two containers cannot take one name. The names are the keys of one object, and `API` and `api`, two keys that are one name for the DNS of the engine, reject the start with a `TypeError` (`src/stack-names.ts`). The first version gave each server the alias `sqlserver` (#9679).
- A harness writes the variables of its databases itself. When three harnesses hold the same lines, they become a helper of `@zukhruf/testing`.
- The tests of this package may use `@zukhruf/testing`, as the layer allows.

## Confirmation

The first version imports only `@zukhruf/testing/docker` and `@zukhruf/testing/sqlserver` from `@zukhruf/testing`. `Docker` of `@zukhruf/docker` and `labels()` of `DockerOwner` replace the first. `containerId` of `Database` (`packages/testing/src/databases/database.ts`) is what a caller passes in place of the second. Each other dependency has the tag `std:base`.
