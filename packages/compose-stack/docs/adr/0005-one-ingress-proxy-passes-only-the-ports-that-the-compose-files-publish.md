# One ingress proxy passes only the ports that the Compose files publish

Changed on 2026-12-25 (#10010) for the version of squid in the Confirmation: the pinned image `ubuntu/squid:7.2-26.04` holds squid 7.7, not 7.2. Its error page says `squid/7.7`. The image's own package list (`/var/lib/chisel/manifest.wall`) names squid 7.7-0ubuntu0.26.04.2. Ubuntu 26.04 came out with squid 7.2, and its updates got 7.7-0ubuntu0.26.04.1 on 2026-10-22 ([publishing history](https://launchpad.net/ubuntu/+source/squid/+publishinghistory)). The tag of the image kept the first version.

Status: Accepted 2026-12-24 (backlog #6585).

Decision-makers: the semantic-layer session of 2026-12-23 for the proxy, and the zukhruf session of 2026-12-24 for the ports, from the ruling of Ezz to close the leaks.

A client outside the stack must use the names that the services use for each other. Otherwise a URL that the app gives out, such as the issuer of a sign-in, is wrong for one of the two. The first version solved that with one proxy, but the proxy passed each port of each service.

## Decision

1. The stack adds one service, `ingress`: squid, on the network of the stack and on one outside network that all stacks share. It publishes one port on `127.0.0.1`, which the engine picks. No other port of the stack is open on the host.
2. The proxy allows a pair of a service and a port only when `ports` of that service has the port as its `target`, with the protocol tcp. It refuses all else with 403. The name must also have an address of a stack, in 10.237.0.0/16 ([ADR 0003](./0003-a-stack-runs-the-apps-own-compose-files-changed-as-data.md)). The DNS of Docker looks outside for the name of a service that does not run, so without this rule a request to an emulator that is called like a real host could go to that host.
3. `host_ip` and `published` have no effect, because no port of a service opens on the host.
4. `stack.fetch` is the platform's own `fetch` with two more fields in its init: `dispatcher`, a `ProxyAgent` of undici, which Node reads, and `proxy`, the URL of the ingress, which Bun reads. On Node, a request goes through a `CONNECT` tunnel, so each byte arrives as the client sent it. Bun sends an `http://` request in absolute form.
5. `stack.fetch` compares the host and the port of its URL with the published ports first, and rejects with a `TypeError` that names them and what the files publish. The ingress is the enforcement, also for `stack.proxy` and for a redirect.

## Considered Options

- **An option of `start()` that lists the reachable ports.** The Compose files already say it, and a test could widen its own list.
- **`expose` as the list.** By the Compose Specification, `expose` is for other services and not for the host.
- **A published port for each service.** The app then sees `127.0.0.1:<port>` as its host.
- **The `fetch` of the npm package undici, as in the first version.** It is a second implementation beside the one of the platform, and the two do not take each other's objects (see Confirmation).
- **Only the refusal of the ingress for `stack.fetch`.** Node then says "fetch failed" with the cause "Request was cancelled.", and Bun gives the 403 of squid. Neither says what to change.

## Consequences

- A service that tests reach needs `ports` in a Compose file.
- A stack whose files publish nothing starts, and `fetch` reaches nothing.
- The ingress answers on `127.0.0.1` of the engine's host. So the engine must run on the machine of the process, until #9670.

## Confirmation

Probed on 2026-12-24 with squid 7.2, Compose 5.6.1 and Engine 29.9.3. The files published port 8080 of two services. Both answered 200, through a tunnel and in absolute form. Port 9090 of the first service, where a server listened, and port 8080 of a third service with no `ports` got 403 in both forms. `docker compose config` gives each port as an object with `target` and `protocol`, also for the short forms `'8080'` and `127.0.0.1:4100:8080`.

Item 4 was probed on 2026-12-24 through squid 7.2, on Node 26.15 and Bun 1.5.0. The `fetch` of the npm package refused a global `Request` ("Failed to parse URL from [object Request]"). It sent a global `FormData` as the text "[object FormData]", and the answer was 200. Its answer was no `instanceof Response`. The `fetch` of the platform with the two fields did all three correctly. `src/reach.test.ts` compares what a service gets through `stack.fetch` with what a server gets from the platform's `fetch` with no proxy between.

The address rule of item 2 was probed on the same day. With a published service `example.com` that did not run, squid without the rule gave the page of the real `example.com`, with status 200, in both forms. With the rule it gave 403, and a service that runs was reached as before.
