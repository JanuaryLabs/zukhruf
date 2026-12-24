# A started stack gives no way into a service

Status: Accepted 2026-12-24 (backlog #6585).

Decision-makers: Ezz, on 2026-12-24: "we need to talk about it and any leaks that makes someone not do blackbox testing", and then the choice to close each leak "and logs() too". The zukhruf session of that day found the leaks in the code.

A black-box test uses an app only through what the app publishes. Such a test survives each change inside the app. A handle that offers more gets used: the first version relied on the harness of its host to hide these members.

| Member of the first version | What a test can do with it                                         |
| --------------------------- | ------------------------------------------------------------------ |
| `database(key)`             | Read and write the app's own database, as its administrator        |
| `login(key, name)`          | Take the password that the app uses                                |
| `container(service)`        | Run a command in the app, and read or change its files             |
| `fetch` and `proxy`         | Reach each port of each service, also those that no file publishes |
| `logs(service)`             | Assert on log lines, which change with the code                    |
| `project`                   | Run `docker compose exec` with that name                           |

## Decision

1. A started stack has `fetch`, `proxy`, `stop(service)` and its disposal, and nothing else.
2. `fetch` and `proxy` reach only published ports ([ADR 0005](./0005-one-ingress-proxy-passes-only-the-ports-that-the-compose-files-publish.md)).
3. `stop()` gives the exit code. The end of a process on its stop signal is what an operator sees, so it is part of the outside.
4. `ComposeStackStartError` gives each service with its state, its health and its exit code. The last lines of a failed service are in its message only. The ingress is not among the services, unless it is what failed, because it is no service of the files. A start that fails with no failed service, such as a name in `start` that is no service or a program that the engine cannot start, rejects with the `ComposeCommandError` of the Compose command ([ADR 0004](./0004-the-package-runs-the-compose-cli-through-command-of-zukhruf-process.md)).

## Considered Options

- **Keep `logs()`, because stdout is an output of the app.** Ezz chose the strict form. An app whose log or event is a product feature sends it over the network, and a receiver in the stack takes it.
- **Give the `Container`, as Testcontainers for Node does.** It has `exec`, `readFile` and `writeFiles`.
- **Leave it to each harness.** Then each harness must know the leaks.

## Consequences

- A test waits for a result through the app's own API, and not for a log line.
- The package cannot stop a harness that passes its own database handle to a test, nor a test that connects to the engine itself. A lint rule on the test files of an app can.
- An error message holds the project's name, for a person who looks at the engine.

## Confirmation

The closed-box testing of .NET Aspire draws the same line: "you don't have direct access to internal services or components from your test code", and a test influences the app "through environment variables or configuration settings" (<https://aspire.dev/testing/overview/>, read on 2026-12-24). In semantic-layer, `container()` is used only to stop the server and read its exit code, and no server test uses `proxy` or `project`.
