# Listening servers are found by the package with its own lsof and ss parse

Status: Accepted 2026-12-17 by Ezz (backlog #8876).

Decision-makers: the zukhruf session 1b97a075, from the measurement below. The architect of 2026-12-17 called listener discovery a host concern; the session rejected that, because which program listens on which port is a fact of the operating system that every served discoverer needs (#8876, DESIGN AGREED).

A model server can listen on any port: a llama.cpp router on 9931, Ollama on 11434 or another port, a second llama-server beside it. A llama.cpp router runs each loaded model in a child server on a port of its own; that child's `/v1/models` names no file, and the router already lists the model with its file and status (`servers.ts:103-107`). Thus the package must know the pid of each listener and the parent of each pid.

## Decision

- `Endpoint = { kind: 'fixed'; origin } | { kind: 'listening'; listeners: ProcessListeners }`.
- `new ProcessListeners({ platform, clock, env })`. `list(programs, signal)` gives each TCP listener whose program name, in lower case, is in `programs`, with `program`, `address` (the local address as the listing prints it, with no zone), `port` and `pid`. It leaves out a listener whose parent is another listener of the result.
- macOS: `lsof -nP -iTCP -sTCP:LISTEN +c 0 -Fpcnt` (exit 1 means no socket; the `t` field tells an IPv6 wildcard, which lsof prints as `*`, so it becomes `[::]`, README Departure 18(i)). Linux: `ss -ltnpH`. Parents: `ps -o pid=,ppid= -p <pids>` (exit 1 means a pid ended), only when there are two listeners or more. The parse is today's `servers.ts:23-124`.
- A served discoverer with a `listening` endpoint asks the listeners of its own programs: `Ollama` asks `ollama`; `LmStudio` asks `lm studio` and `lms`; `LlamaCppRouter` asks `llama` and `llama-server`; `Omlx` asks `omlx`. Each server is asked at the address it listens on, a wildcard at loopback (`*` and `0.0.0.0` at `127.0.0.1`, `[::]` at `[::1]`), each port once. No listener is no problem: the server does not run.

## Considered Options

- **npm `systeminformation` 6.0.2 `networkConnections()`.** On the devbox on 2026-12-17 it gave `pid: null` for 51 of 51 listeners, where `ss -ltnpH` gave the pid for 30. The router-child filter needs the pid.
- **The host finds the ports and gives fixed endpoints.** Each host would copy the parse and the child filter; the filter is knowledge of the llama.cpp router, which is this package's domain.
- **Fixed default ports only** (`opencode-local-provider`: 11434, 1234, 8080). A router on 9931 and a second llama-server are missed.

## Consequences

- Windows has no `lsof` or `ss`; the first release has `platform: 'darwin' | 'linux'`.
- Each served discoverer runs its own `lsof` or `ss`. A host that wants one run gives each discoverer a fixed endpoint.

## Confirmation

- Devbox, 2026-12-17: `systeminformation` 6.0.2 `networkConnections()` pid null for 51/51 listeners; `ss -ltnpH` pid for 30 (#8876, R12).
- `servers.ts:111` (the router-child filter) and the Mac mini runs of `models` since bce342d.
- Tests in `src/process-listeners.test.ts` (unit 2): "a socket that this process listens on is a listener with its address, port and pid" (real `ss` or `lsof`), the `ss -ltnpH` rows (captured lines, each address form: `127.0.0.1`, `[::1]`, `*`, `0.0.0.0`, `[::]`, a zone), the `lsof -Fpcnt` rows (an `lsof` stand-in that cuts a command to 9 characters without `+c 0` and refuses a call without `-sTCP:LISTEN` and `-Fpcnt`; unit 3 adds "an IPv6 wildcard, which lsof prints as *, is [::]"), "a child of another listener is left out, as a llama.cpp router's child server" (both platforms), "a listener that ended before ps read its parent stays a listener", the ExitError rows of `ss`, `lsof` and `ps`, and "an abort while ps runs rejects the list with its reason". In `src/served.test.ts`: "a listening endpoint asks the listeners of the discoverer programs, and leaves out a router child", "a listening endpoint asks a lone llama-server" (and a lone `omlx`), "a listening endpoint asks a port with an IPv6 and an IPv4 listener once, at 127.0.0.1", "a listening endpoint asks a server bound only to ::1 at [::1]".
