# A callback of ServerConfig answers a global request that is no forwarding request

Status: Accepted 2026-12-26 (backlog #4596).

Decision-makers: the main session of the debt and defect sweep of 2026-12-25, which chose the shape from the sources of the leaders. The owner ruled "follow the leaders" on 2026-12-26, on the question whether the loop over `requests()` may also get the requests of a vendor.

A client sends a global request on the connection, not on a channel (RFC 4254 §4). `serverConn.requests()` gives the host the forwarding requests of `ssh -R` ([ADR 0011](./0011-the-package-has-a-server-as-go-and-rust-do.md)). ssh2 answered each other request itself and showed none of them (`server.js:1146-1203` of 1.17.0), so a host could not see or answer a request of a vendor.

Two facts make the path of such a request more than a detail:

- The answers go out in the order of the requests (RFC 4254 §4). A request with no answer holds back the answer to each later one.
- A client uses a global request to ask whether the connection lives. OpenSSH sends `keepalive@openssh.com` for `ServerAliveInterval`, exits with 255 when too many have no answer, and counts a success and a failure alike (`clientloop.c:477`, `:490`).

What the leaders do with a request that is no forwarding request:

| Server          | Who answers it                                                                                                                                                                          | A keepalive                                                                                                                 |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| paramiko        | A hook of the host, `check_global_request(kind, msg)`, beside the hook for forwards (`server.py:270`, `:238`; `transport.py:2810`). Its return is the answer, and it refuses by default | The same hook                                                                                                               |
| Apache MINA     | A chain of handlers that the host can extend. An exception is a failure (`AbstractConnectionService.java:878`)                                                                          | The library, with success, for each name that starts with `keepalive@` or `keep-alive@` (`KeepAliveHandler.java:44`, `:50`) |
| gliderlabs/ssh  | A handler of the host by name, or the one of the name `"default"` (`server.go:67`, `:330`). Its return is the answer; without one, a failure                                            | The same                                                                                                                    |
| Go x/crypto/ssh | The host, from one channel that also has the forwards (`mux.go:305`)                                                                                                                    | The host                                                                                                                    |
| OpenSSH's sshd  | The server, with a failure (`serverloop.c:801`, `:886`)                                                                                                                                 | The same                                                                                                                    |
| ssh2            | The library, with a failure (`server.js:1202`)                                                                                                                                          | The same                                                                                                                    |
| russh           | The library, with a failure (`encrypted.rs:2074`)                                                                                                                                       | The same                                                                                                                    |
| asyncssh        | The library, with a failure (`connection.py:3484`)                                                                                                                                      | The library, with success for `keepalive@openssh.com` (`:3609`)                                                             |

The three that give such a request to the host on a path separate from the forwards take the answer from the handler. Only Go puts it beside the forwards. The lines are those of openssh-portable be00e0e67, golang/crypto 9fdfd382d, gliderlabs/ssh 909fa952d, russh 44cdd0877, mina-sshd d705d6749, paramiko e93073265, asyncssh 69f899e0f and ssh2 1.17.0.

## Decision

The optional callback `globalRequest(user, name, payload)` of `ServerConfig` answers a global request that is no forwarding request. What it returns is the data of `SSH_MSG_REQUEST_SUCCESS`. What it throws refuses the request. Without it, the server refuses each such request at once, as before. `requests()` and the type `GlobalRequest` stay as they are: they have only the forwarding requests.

`ServerConfig` already answers the questions of a client in this way: an auth callback gets the user first, a return allows, and a throw refuses. The package uses an async iterator for what the host keeps, such as a channel or a listener, and a callback for a question with one answer.

The server answers these itself, and the callback does not get them:

- **A keepalive: failure, at once.** It is each name that starts with `keepalive@` or `keep-alive@`, as in Apache MINA. The domain is different in each client: JSch sends `keepalive@jcraft.com`, libssh2 `keepalive@libssh2.org`. Any prompt answer is right, so there is nothing to decide. The answer stays the failure that ssh2 sent before, and that sshd sends.
- **`no-more-sessions@openssh.com`: success.** The server then refuses each later session, as sshd does.
- **`hostkeys-00@openssh.com`: failure.** Only a server sends it.
- **Each request before the login: failure.**

The rules for the calls:

- **One call runs at a time, in the order of the requests**, as in paramiko, MINA and gliderlabs.
- **At most 16 requests have no result yet, the running one included. The server refuses one more.** 16 is Go's `chanSize` (`handshake.go:28`). Go then stops to read the connection, and asyncssh ends it at 256 (`connection.py:272`). To refuse is the choice of this package: it costs the client one request, not its connection. The number is a constant beside the calls that it bounds in `src/server.ts`, as the 32 of [ADR 0015](./0015-a-shared-connection-has-at-most-32-channel-opens-in-flight-and-a-permit-ends-with-its-open.md) is. Each connection has its own 16.
- **A call that returns its data without a promise, and that waits behind no other call, ends before the server handles the next request.** So a callback that never returns a promise never meets the limit, and gets each request of a burst, as the handlers of paramiko, MINA and gliderlabs do.
- **When the client wants no reply, the callback runs, and nothing goes to the wire.** The host does not see that no reply is wanted, as in paramiko.
- **The calls still run after the client left, and their results are dropped.** The callback gets no signal, as no other callback of `ServerConfig` gets one.

Three things differ from paramiko's hook: a refusal is a throw and not `False`, the callback can be async, and it never gets a keepalive. The callback must be able to be async because an answer can need a promise, such as that of `PrivateKey.sign` of this package.

## Considered Options

- **The requests of a vendor in `requests()`, beside the forwards, as Go does.** This was the first shape of #4596. A host that is written for forwards only then gets a request that it does not know. When it takes one request and stops, leaves its loop after one, or throws on the type, the forward behind that request fails, where it worked before (four hosts, run with an ssh2 client). A request can also be left with no answer, so the server needs a rule for when to refuse it.
- **A second async iterator on `ServerConn`.** No leader has it. A request can be left with no answer, as above. A request that comes after the login and before the host starts the loop is refused, so the result depends on timing.
- **A map of handlers by name, as in gliderlabs/ssh.** The map can hold a name that never fires, such as `tcpip-forward` or `keepalive@openssh.com`. A host cannot see a name that it did not list, and #4596 asks that it can.
- **Keepalives to the host too.** A host gains nothing, because a success and a failure mean the same to the client. A slow callback then costs each client with keepalives its connection.
- **A signal of the end of the connection for the callback.** No other callback of `ServerConfig` has one. The flaw of the choice: up to 16 calls work for a client that is gone.

## Consequences

A host can see and answer a request of a vendor. A host without the callback sees two changes, both in `accept()` of a forward. After the client left, it does nothing, where it threw for a client with compression. For a `tcpip-forward` of port 0, it throws a `RangeError` in the loop of the host when the port does not fit an unsigned 32-bit number, where the client got a wrong number, or no answer when it wanted none. That port is a mistake of the host. The clients of a host without this mistake see no change.

**The price.** A slow call for a request that wants a reply holds back the answer to each later request of that client, a keepalive too. So does a slow call for a request that wants no reply, when a request that wants one waits for its call behind it. A client that sends a keepalive each second and gives up after two with no answer ended the connection at a callback of 6 s, and at a call of 4.5 s for a request with no reply that had such a request behind it. No shape with an async answer avoids this, because of the order of the answers. The leaders pay the same or more: russh awaits its handlers in the read loop of the connection (`session.rs:754`). Only a host that gives the callback can be slow in this way.

**The flaws of this shape.** A promise has no result while the server handles the rest of a burst, also the promise of an `async` function that waits for nothing. Of more than 16 requests in one burst, the server then refuses those over the limit, where Go lets them wait. An error in the callback that is a mistake of its code looks like a refusal, and the server reports it nowhere. The name `globalRequest` is close to the type `GlobalRequest`, which has only the forwarding requests; the comments of both say so.

**What a host still cannot do.** It cannot see or answer a keepalive. It cannot answer `hostkeys-prove-00@openssh.com` either, though the callback gets it: the answer signs the session identifier (`serverloop.c:771-777`), and the package does not give that to the host. A client asks it only after the server sent `hostkeys-00@openssh.com`, which the package cannot send.

The package now takes the place of an internal handler of ssh2. `src/ssh2-server-channel.ts` lists its lines, to check again at each version of ssh2.

## Confirmation

- `src/server-channel-close.test.ts`: the data of a call and of its answer, a throw and a rejection, no callback, no reply wanted, one call at a time, the 17th request, a burst to a callback that returns no promise, the order of the answers with a forward behind a slow call, a call that ends after the client left, the names that the server keeps, the names that only look like a keepalive, and a request before the login.
- `src/keepalive.test.ts` and `src/server.test.ts`: a keepalive gets its answer, and the real `ssh -R` with keepalives stays connected to four hosts, among them one that works long after it accepted and one that takes one request and stops.
- 33 mutants of the new code, in memory, each turned a test red.
- Probes of 2026-12-26 with OpenSSH 10.6p2 (27 hosts) and ssh2 1.17.0 (13 hosts, without the callback): each row is equal to the one before this change. The two runs with a slow callback, 6 s with a reply and 4.5 s without one, ended with "Keepalive timeout".
