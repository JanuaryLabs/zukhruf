# The order of lines is said by one list, only where systemd reads it

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "the lines of a list with more than one directive stay in its order, at the place of its key", "the order of the keys changes no byte", "every reset of a section is written before its first value", "DefaultInstance is written before Also, also when it is given after it" in `src/render.test.ts`; "the keys and the lines of a list have the order of a unit file" in `src/assignment.test.ts`; and "systemd … gives a service its sockets in the order of the list, and each connection an instance of a template" in `src/socket-file.test.ts`. The others are deleted.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186, from the source of systemd 263 and 259, probes on both versions, and the source of the tools below.

A unit file class takes the keys of a section as an object. The renderer writes them by name, so the same keys give the same text, and the order of the keys in the object says nothing. For most keys that is right, because systemd keeps each key in a place of its own. In three places, systemd reads the order of the lines of different keys, and the order by name gives a wrong result:

- **The sockets of a socket unit.** The eight `Listen…` keys, such as `ListenStream` and `ListenFIFO`, add to one list. The service gets its sockets in the order of that list: "Sockets configured in one unit are passed in the order of configuration" (systemd.socket(5), `ListenStream=`). A program that takes descriptor 3 for its first address gets another socket when the lines move.
- **The input of a program.** `StandardInputText` and `StandardInputData` add to one buffer, which "is joined strictly in the order the settings appear in the unit file" (systemd.exec(5), `StandardInputText=`).
- **The default instance of a template.** systemd expands the `%i` of `Also=` while it reads that line, with the `DefaultInstance=` of a line before it. By name, `Also` comes first. Then `systemctl enable` fails: "Refusing to operate on template unit".

A list for each key keeps the order inside that key. It cannot say "a stream, then a FIFO, then a stream".

## Decision

**Where lines of different keys fill one list of systemd, and their order is the meaning, one key of the package holds the list.** There are two such keys: `Listen`, and `StandardInput` with `{ data }`.

```ts
Listen: [
  { ListenStream: '/run/s' },
  { ListenFIFO: '/run/f' },
  { ListenStream: 80 },
],
StandardInput: {
  data: [
    { StandardInputText: 'a' },
    { StandardInputData: new Uint8Array([100]) },
    { StandardInputText: 'b' },
  ],
},
```

- **Each member is one line, under the full name of its key.** The type `Lines` asks for one member or more, and for exactly one key in each. A reader finds the key in the manual, and an error of the renderer names it.
- **The separate keys do not compile.** `ListenDatagram` beside `Listen`, or `StandardInputText` beside `StandardInput`, is a type error. So is the word `'data'` alone, which gives the program `/dev/null`.
- **The names of the holders come from systemd.** `Listen` is the property of the manager for the same list. `data` is the word of `StandardInput=` in systemd.exec(5). The property for the input is `StandardInputData`, but that is also the name of a key that takes only Base64, so it would mislead here.
- **The lines stand together, at the place of their holder.** The renderer writes `StandardInput=data` before the lines of the input.
- **All other keys come by name, with `DefaultInstance` first.** The caller has nothing to say there: `DefaultInstance` after `Also` has no use.
- **Where a later line of another key changes what an earlier one says, the order by name is already right.** `TimeoutSec` comes before `TimeoutStartSec` and `TimeoutStopSec`, and `CPUSchedulingPolicy` before `CPUSchedulingPriority`, so the more specific key has the last word. A test holds these pairs, and the renderer has no second table for them.

## Considered Options

- **The order of the keys of the object.** A spread changes it without a word, and one key cannot come two times, so a stream, a FIFO and a stream cannot be said.
- **A key with raw lines.** It has the order, and loses the types and the escapes.
- **An `order` number on each value.** Two values can have the same number, and the order is then in two places.
- **A whole section as a list of lines, as in go-systemd.** The caller would have to order each key of a section for the sake of these few, and could give a key with one value two times.
- **Members with the kind of the property, `{ Stream: '/run/s' }`.** It is shorter. But the renderer needs a map back to the key, the input has no such kinds, and a reader of the manual searches for `ListenStream`.
- **Members as pairs, `['ListenStream', '/run/s']`.** In this package a list of words is a command.
- **A key `StandardInputData` that holds the list, as the property does.** It has the name of the key for Base64, and `StandardInput: 'null'` could stand beside the data.
- **Lists for the pairs that the order by name has right.** The other order has no use: a `TimeoutSec` after a `TimeoutStopSec` replaces it.
- **One list for each family whose order is the meaning, with its lines under their own keys.** This option was selected.

## Consequences

- Two streams need the word `ListenStream` two times. In return there is one way to write the addresses, and the text has them in the order of the list.
- `Listen` and `StandardInput` are each one key with one reset, because an empty value of one member takes the whole family away. In a drop-in, `Listen: { reset: true }` writes `ListenStream=`, and `StandardInput: { reset: true }` writes `StandardInputData=`. Without a reset, the lines of a drop-in follow those of the unit file.
- A new `Listen…` key of systemd that the same function reads needs one row in `BY_KEY` of `scripts/kinds.ts`, for the kind of its value. When no kind of `KINDS` in that file fits the value, it needs a row there too. The directives script fails until these rows are there, and then puts the key into `Listen`, because `IN_ORDER` names the function and not the key.
- A new family whose order is the meaning needs a row in `IN_ORDER` of `scripts/kinds.ts` for each function that reads its lines, a branch in `directives()` of `src/render.ts`, and the key that resets it in `FAMILY_RESETS` of the same file. The type after `satisfies` at the end of `FAMILY_RESETS` must name the new holder too, as it names `Listen` and `StandardInput`, or the row does not compile. When its holder is a key of systemd, as `StandardInput` is, the type of that key also has to take the list.
- The sort by name has one exception by hand, `DefaultInstance`. A new key whose value systemd needs while it reads a line that comes before it by name would need the same.

## Confirmation

- **Tests of the text**, in `src/render.test.ts`: "the lines of a list with more than one directive stay in its order, at the place of its key", "the order of the keys changes no byte", "every reset of a section is written before its first value", and six cases of "… is written before …, also when it is given after it", one for each pair. In `src/assignment.test.ts`: "the keys and the lines of a list have the order of a unit file".
- **Tests of the types.** `src/directives.test.ts`, "the sockets and the texts of the input compile only as the lines of one list": the separate keys, an empty list, a line with two keys, a line with none and the word `'data'` do not compile. `src/socket-file.test.ts`: "an address outside the list does not compile".
- **Tests with a real systemd, on 263 and 259.** `src/render.test.ts`, "systemd … takes the sockets in the order of their lines, and enables what a template names with its default instance". `src/socket-file.test.ts`, "systemd … gives a service its sockets in the order of the list, and each connection an instance of a template": a program reads the address of each descriptor that it got.
- **Mutation results.** Nine mutants of this order, and a test or the type check caught each one. Six are in the code: the lines of a list sorted by key; no `StandardInput=data`; `byName` without `DefaultInstance`; `byName` that sorts nothing; and no sort in `render()` and in `assignments()`. Three are in the types: `src/directives.generated.ts` edited by hand, each time to what it would be without one of the three rows of `IN_ORDER`. No row was taken out, and the directives script did not write these files.
- **Probes on systemd 263 and 259**, with units written by hand, one run on each version, and the same result on both:
  - A stream, a FIFO, a datagram and a stream reached the service as descriptors 3, 4, 5 and 6, in that order. A text, data and a text reached the program in that order.
  - `Also=tx@%i.service` before `DefaultInstance=main` made `systemctl enable` fail. After it, the instance `main` of the other template was enabled.
  - An empty `ListenFIFO=` in a drop-in took away a stream and a datagram socket. An empty `StandardInputData=` took away a text.
- **The source of systemd.**
  - The eight keys have one parser: `src/core/load-fragment-gperf.gperf.in`, v263 lines 503 to 510, v259 lines 483 to 490. It adds to one list: `src/core/load-fragment.c`, v263 line 763, v259 line 701.
  - The two keys of the input add to `stdin_data`: the same file, v263 lines 1298 to 1301 and 1356 to 1359, v259 lines 1244 to 1247 and 1302 to 1305.
  - `config_parse_also()` expands the name while it reads the line: `src/shared/install.c`, v263 line 2073, v259 line 1302.
  - The property `Listen` is one list with a kind for each member, `a(ss)`: `src/core/dbus-socket.c`, v263 line 123, v259 line 96.
  - `TimeoutSec` sets both timeouts, and a policy moves the priority into its range: `src/core/load-fragment.c`, v263 lines 2502 to 2505 and 1593, v259 lines 2409 to 2412 and 1544.
- **The tools that write unit files.** Those with a structure of keys lose an order across keys. Those with a flat list of lines keep it, and have no type for a key. The property of systemd has both an order and a kind, and `Listen` follows it.
  - NixOS writes `socketConfig`, then all streams, then all datagrams: [`nixos/lib/systemd-lib.nix`](https://github.com/NixOS/nixpkgs/blob/26.05/nixos/lib/systemd-lib.nix#L841-L843), lines 841 to 843 of 26.05.
  - Home Manager makes each section from a Nix set, which has no order, and a list repeats its key: [`modules/systemd.nix`](https://github.com/nix-community/home-manager/blob/release-26.05/modules/systemd.nix#L33-L34), lines 33 and 34 of release-26.05.
  - Four npm packages write the keys in the order of the object, each with all of its values: `systemd-ts` 263.0.0 (`src/main/internal.ts` line 149), `@gongt/systemd-unit-generator` 0.0.27 (`src/index.ts` lines 32 to 54), `@james-pre/systemd` 0.2.0 (`dist/unit.js` line 6) and `@systemd-js/conf` 0.11.2 (`lib/ini.js` line 140).
  - go-systemd keeps "ordered options" for each section: [`unit/serialize.go`](https://github.com/coreos/go-systemd/blob/v22.6.0/unit/serialize.go#L32-L42), lines 32 to 42 of v22.6.0.
  - Podman keeps the lines of a group in a list: [`pkg/systemd/parser/unitfile.go`](https://github.com/containers/podman/blob/v5.7.0/pkg/systemd/parser/unitfile.go#L36), line 36 of v5.7.0.
  - `systemd-unit-edit` 0.1.5 (crates.io) adds a line at the end of a section with each call of `add()`: `src/unit.rs` line 607.

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
