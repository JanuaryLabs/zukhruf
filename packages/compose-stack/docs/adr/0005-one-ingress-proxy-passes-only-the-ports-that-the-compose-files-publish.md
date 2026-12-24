# One ingress proxy passes only the ports that the Compose files publish

Status: Proposed 2026-12-24 (backlog #6585).

Decision-makers: the semantic-layer session of 2026-12-23 for the proxy, and the zukhruf session of 2026-12-24 for the ports, from the ruling of Ezz to close the leaks.

A client outside the stack must use the names that the services use for each other. Otherwise a URL that the app gives out, such as the issuer of a sign-in, is wrong for one of the two. The first version solved that with one proxy, but the proxy passed each port of each service.

## Decision

1. The stack adds one service, `ingress`: squid, on the network of the stack and on one outside network that all stacks share. It publishes one port on `127.0.0.1`, which the engine picks. No other port of the stack is open on the host.
2. The proxy allows a pair of a service and a port only when `ports` of that service has the port as its `target`, with the protocol tcp. It refuses all else with 403.
3. `host_ip` and `published` have no effect, because no port of a service opens on the host.
4. `stack.fetch` uses a `CONNECT` tunnel, so each byte arrives as the client sent it.

## Considered Options

- **An option of `start()` that lists the reachable ports.** The Compose files already say it, and a test could widen its own list.
- **`expose` as the list.** By the Compose Specification, `expose` is for other services and not for the host.
- **A published port for each service.** The app then sees `127.0.0.1:<port>` as its host.

## Consequences

- A service that tests reach needs `ports` in a Compose file, or in its entry of `services`.
- A stack whose files publish nothing starts, and `fetch` reaches nothing.
- The ingress answers on `127.0.0.1` of the engine's host. So the engine must run on the machine of the process, until #9670.

## Confirmation

Probed on 2026-12-24 with squid 7.2, Compose 5.6.1 and Engine 29.9.3. The files published port 8080 of two services. Both answered 200, through a tunnel and in absolute form. Port 9090 of the first service, where a server listened, and port 8080 of a third service with no `ports` got 403 in both forms. `docker compose config` gives each port as an object with `target` and `protocol`, also for the short forms `'8080'` and `127.0.0.1:4100:8080`.
