# Recipe: Inject faults across a grid

**Use case.** Code that talks over a network must survive a bad link: a slow answer, a partition, a reset, an answer that stops in the middle, a peer that is gone. Fault injection puts these faults on purpose between the code and a real server. Chaos engineering runs it as a chaos experiment: state a hypothesis about the steady state of the system, inject a fault, and check that the steady state holds ([Principles of Chaos Engineering](https://principlesofchaos.org)). In Taguchi's robust parameter design, the faults are noise factors: conditions in use that the code does not control, but that an experiment can set (Montgomery, _Design and Analysis of Experiments_, robust parameter design). Today a test picks one fault by hand, on one stream, and the faults that nobody picked are never tried. Declare the faults as a search space instead, and the grid tries each fault on each stream.

**What you need.** `SearchSpace` and `grid` from `@zukhruf/search-space`, `Proxy` and its toxics from `@zukhruf/chaos`, `Server` and `TcpEndpoint` from `@zukhruf/net`, a real server, a client with a deadline, and a steady-state hypothesis. Here the hypothesis is: the client always ends before its deadline, with a reply or a clear error.

## The steps

1. Declare a factor `toxic`. Make each fault a level, with its source, and put the settings of a fault (its stream, its time, its count of bytes) on that level as conditional factors. Add a level `none` with no fault: it is the control.
2. For each configuration of the grid, make a new `Proxy` to the real server and serve it on its own `TcpEndpoint`. No fault then reaches the next configuration.
3. Add the toxics of the configuration with `proxy.add`. A fault on both streams is two adds.
4. Connect the client to the proxy, give it a deadline, and record how it ends.
5. Compare each outcome with the steady-state hypothesis.

## The program

The real server answers the line `ping` with the line `pong`. For each of the 14 configurations, the client connects through a new proxy, writes `ping`, and waits 500 ms for `pong`. The program records how the client ends: `reply`, `reset` (`ECONNRESET`), `closed` (the end of the connection with no reply) or `deadline`. Each line shows the index in the grid, the values, the first 8 characters of the configuration id, the outcome and the time in ms.

```ts title="faults.ts"
import { type SocketAddress, connect } from 'node:net';

import {
  Latency,
  Proxy,
  ResetPeer,
  StallAfter,
  Timeout,
  type Toxic,
  Vanish,
} from '@zukhruf/chaos';
import { Server, TcpEndpoint } from '@zukhruf/net';
import { SearchSpace, type Values, grid } from '@zukhruf/search-space';

const stream = [
  { value: 'upstream', source: 'chaos README: the stream from the client' },
  { value: 'downstream', source: 'chaos README: the stream to the client' },
] as const;

// The noise factors: faults of the link that the client does not control.
const space = new SearchSpace({
  toxic: [
    {
      value: 'none',
      source:
        'the control: a perfect link, the steady state (principlesofchaos.org)',
    },
    {
      value: 'latency',
      source: 'chaos README, Choose a fault: a slow link',
      factors: {
        stream,
        ms: [
          {
            value: 50,
            source: 'chaos README: a slow link, under the deadline',
          },
          { value: 1000, source: 'chaos ADR 0005: slowProxy.slowDown(1_000)' },
        ],
      },
    },
    {
      value: 'timeout',
      source: "chaos README, Choose a fault; Toxiproxy's timeout",
      factors: {
        stream,
        ms: [
          { value: 0, source: 'chaos README: a partition' },
          { value: 100, source: 'chaos README: no answer, then a close' },
        ],
      },
    },
    {
      value: 'reset-peer',
      source: "chaos README, Choose a fault: a reset; Toxiproxy's reset_peer",
      factors: { stream },
    },
    {
      value: 'stall-after',
      source:
        'chaos README, Choose a fault: a stall in the middle of an answer',
      factors: {
        bytes: [
          {
            value: 0,
            source: 'chaos ADR 0005: StallAfter holds from the start',
          },
          {
            value: 2,
            source: "chaos README: a stall in the middle of 'pong\\n'",
          },
        ],
      },
    },
    {
      value: 'vanish',
      source:
        'chaos README, Choose a fault: a machine that is gone (both streams)',
    },
  ],
});

// The toxics of one configuration; a fault on both streams is two adds.
function toxicsOf(values: Values<typeof space.factors>): Toxic[] {
  switch (values.toxic) {
    case 'none':
      return [];
    case 'latency':
      return [new Latency({ stream: values.stream, latency: values.ms })];
    case 'timeout':
      return [new Timeout({ stream: values.stream, timeout: values.ms })];
    case 'reset-peer':
      return [new ResetPeer({ stream: values.stream, timeout: 0 })];
    case 'stall-after':
      return [new StallAfter({ stream: 'downstream', bytes: values.bytes })];
    case 'vanish':
      return [
        new Vanish({ stream: 'upstream' }),
        new Vanish({ stream: 'downstream' }),
      ];
  }
}

type Outcome = 'reply' | 'reset' | 'closed' | 'deadline';

// The client: it writes 'ping' and waits for 'pong' until its deadline.
async function ping(
  address: SocketAddress,
  deadline: number,
): Promise<Outcome> {
  const signal = AbortSignal.timeout(deadline);
  const socket = connect({ host: address.address, port: address.port, signal });
  try {
    socket.setEncoding('utf8');
    socket.write('ping\n');
    let reply = '';
    for await (const chunk of socket) {
      reply += chunk;
      if (reply === 'pong\n') return 'reply';
    }
    return 'closed';
  } catch (error) {
    if (signal.aborted) return 'deadline';
    if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') return 'reset';
    throw error;
  } finally {
    socket.destroy();
  }
}

// The real server: a line 'ping' gets the line 'pong'.
// The Server ignores a reset of an accepted socket, so the handler needs no
// 'error' listener.
await using server = await new Server((socket) => {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      if (buffer.slice(0, end) === 'ping') socket.write('pong\n');
      buffer = buffer.slice(end + 1);
    }
  });
}).serve(new TcpEndpoint());

const counts = new Map<Outcome, number>();
const design = grid(space);
for (let index = 0; index < design.length; index++) {
  const configuration = design.at(index);
  await using proxy = new Proxy(
    { host: server.address.address, port: server.address.port },
    { clock: globalThis },
  );
  await using hop = await new Server(proxy.forward, {
    allowHalfOpen: true,
  }).serve(new TcpEndpoint());
  using faults = new DisposableStack();
  for (const toxic of toxicsOf(configuration.values)) {
    faults.use(proxy.add(toxic));
  }

  const started = performance.now();
  const outcome = await ping(hop.address, 500);
  const elapsed = Math.round(performance.now() - started);
  counts.set(outcome, (counts.get(outcome) ?? 0) + 1);

  const values = Object.entries(configuration.values)
    .map(([factor, value]) => `${factor}=${value}`)
    .join(' ');
  console.log(
    `${String(index).padStart(2)}  ${values.padEnd(40)} ${configuration.id.slice(0, 8)}  ${outcome.padEnd(8)} ${String(elapsed).padStart(4)} ms`,
  );
}
console.log(Object.fromEntries(counts));
```

Run it from a folder with the workspace's `node_modules` linked into it:

```sh
node --conditions=@zukhruf/source faults.ts
```

Output on Node.js v26.14.0 (the times change from run to run; the ids do not):

```
 0  toxic=none                               9442ab08  reply       7 ms
 1  toxic=latency stream=upstream ms=50      43c40d6f  reply      55 ms
 2  toxic=latency stream=upstream ms=1000    15bfb7dc  deadline  501 ms
 3  toxic=latency stream=downstream ms=50    9ef8a6ef  reply      54 ms
 4  toxic=latency stream=downstream ms=1000  89373704  deadline  500 ms
 5  toxic=timeout stream=upstream ms=0       33d2616d  deadline  501 ms
 6  toxic=timeout stream=upstream ms=100     f84848ed  closed    107 ms
 7  toxic=timeout stream=downstream ms=0     0adc16af  deadline  501 ms
 8  toxic=timeout stream=downstream ms=100   2c0bcbad  closed    103 ms
 9  toxic=reset-peer stream=upstream         16f4fa6c  reset       2 ms
10  toxic=reset-peer stream=downstream       feb7ddd6  reset       1 ms
11  toxic=stall-after bytes=0                0125ff90  deadline  500 ms
12  toxic=stall-after bytes=2                93fc1062  deadline  501 ms
13  toxic=vanish                             a0305029  deadline  502 ms
{ reply: 3, deadline: 7, closed: 2, reset: 2 }
```

## What the output shows

- **The control replies.** With no toxic (index 0), the reply arrives in 7 ms. A latency of 50 ms on one stream (1, 3) adds those 50 ms and a few more, and the reply still arrives.
- **A reset and a close end the client with a clear error.** `ResetPeer` on either stream (9, 10) gives `ECONNRESET` at the first chunk on that stream, in 1 or 2 ms. `Timeout` with 100 ms (6, 8) drops the chunks and closes the connection after 100 ms, so the client sees an end with no reply.
- **The deadline ends 7 of the 14 clients.** These are a latency of 1000 ms (2, 4), a partition (5, 7), a stall at 0 and at 2 bytes (11, 12) and a vanished peer (13). With a latency of 1000 ms, the reply would arrive later than the deadline. For the other five, nothing from the link ends the client: a partition closes no socket, a stall holds the rest of the answer and its end, and a vanished peer sends no byte, no end and no reset (the README of `@zukhruf/chaos`, "Choose a fault"). At 2 bytes the client has `po` and waits for the rest.
- **The hypothesis holds only because of the deadline.** Each client ends by 502 ms: with a reply, with a reset or a close, or with the error of its deadline. Without the deadline, the client of a partition, a stall or a vanished peer gets nothing from the link that ends its wait. A test that tries only the faults that reset or close the connection does not find this.

## Things to know

- **The faults act on the network link only.** A toxic acts on the bytes of one stream of each connection between the client and the server. `@zukhruf/chaos` has no fault for a process that stops, a clock that is wrong or a disk that is full.
- **Run a failed configuration again from its line.** `grid(space).at(i)` gives the configuration at index `i` of the same space, because the grid is ordered by declaration ([ADR 0004](../adr/0004-the-grid-is-ordered-by-declaration-and-decoded-by-index.md)). The values on the line are the whole input: `space.configuration(values)` runs it again in a later version of the space, where the index can change ([ADR 0006](../adr/0006-the-space-says-what-is-legal-and-a-design-chooses-what-to-run.md)). Keep the id to store an outcome: it is the hash of the values, so it stays the same when the space gets more levels ([ADR 0005](../adr/0005-a-configuration-is-named-by-the-hash-of-its-values.md)).
- **The proxy takes a clock.** The program gives `globalThis`. A test can give the clock of `@sinonjs/fake-timers`, so that a latency or a timeout does not take real time (the README of `@zukhruf/chaos`, "Forward to a real server").
- **One run of each configuration measures no time well.** The times above come from one run. To compare times, loop over `runs([...grid(space)], { randomize: defaultRng(seed), replicates: 10 })` instead of the grid, with `defaultRng` from `@zukhruf/random`. Each replicate runs every configuration again, in its own random order ([ADR 0010](../adr/0010-runs-put-a-design-in-a-random-order-with-replicates-repeats-and-blocks.md), [Fisher's three rules for a fair test](../design-of-experiments.md#fishers-three-rules-for-a-fair-test)).
- **To make each configuration its own test, give the grid to `test.each`.** `test.each` of `@zukhruf/parameterized-test` takes an array, so spread the grid: `test.each([...grid(space)], (configuration) => test(…))`. Then a failed configuration fails its own test, and the other tests still run ([Generate combinatorial tests for test.each](./combinatorial-testing-with-test-each.md)).
