# Recipe: Let a number of processes work at once

**Use case.** Several processes on one host run a heavy job, for example a render. The machine can run three renders at once. A fourth render at the same time makes all of them slow. A `Mutex` lets only one render run, and with no lock, all of them run at once. A `Semaphore` lets at most three run. A heavy render can count as two. When a process crashes during a render, its permit must come back.

**Lock store.** A host lock store that grants in first-come order (a `FifoLockStore`). This recipe uses [SocketStore](../stores/socket-store.md). [TicketQueueFileStore](../stores/ticket-queue-file-store.md) also works. Each process creates it with the **same directory**.

## The steps

1. In each process, create a `SocketStore` with the same directory, and a `Mutex` over it.
2. In each process, create a `Semaphore` with the same `name` and the same `permits`.
3. Before the job, call `await using permit = await semaphore.acquire({ signal, weight })`. Give `weight: 2` for a job that costs two permits.
4. Do the job. When the block ends, `await using` gives the permit back.

## The program

The parent process starts five workers. Each worker acquires a permit of the semaphore `renders`, which has 3 permits, and holds it until the parent says "done". The parent kills the worker `crashing` while it holds its permit. The worker `heavy` takes a weight of 2. The parent waits with `waiting()` until `heavy` and then `c` are in the line. It prints the number of held permits at the start, after each grant and at the end, with `holders()`.

```ts title="share-permits.ts"
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { Mutex, Semaphore } from '@zukhruf/mutex';
import { SocketStore } from '@zukhruf/mutex/socket';

const {
  positionals: [role, shared, weight],
} = parseArgs({ allowPositionals: true });

function renders(store: SocketStore): Semaphore {
  // Every process gives the same name and the same number of permits.
  return new Semaphore({
    mutex: new Mutex(store),
    name: 'renders',
    permits: 3,
  });
}

if (role === 'worker') {
  await using store = new SocketStore(shared!, { clock: globalThis });
  const semaphore = renders(store);
  await using permit = await semaphore.acquire({
    signal: undefined,
    weight: Number(weight),
  });
  process.send!('holding');
  await once(process, 'message'); // The render runs until the parent says "done".
  permit.signal.throwIfAborted();
  process.disconnect();
} else {
  const directory = await mkdtemp(join(tmpdir(), 'renders-'));
  {
    await using store = new SocketStore(directory, { clock: globalThis });
    const semaphore = renders(store);
    const log = async (text: string) =>
      console.log(`${text.padEnd(28)} holders: ${await semaphore.holders()}`);
    await log('start');

    function start(name: string, weight: number) {
      const worker = fork(import.meta.filename, [
        'worker',
        directory,
        String(weight),
      ]);
      const holding = once(worker, 'message').then(() =>
        log(`${name} holds ${weight}`),
      );
      const done = async () => {
        console.log(`the parent says "done" to ${name}`);
        worker.send('done');
        await once(worker, 'exit');
      };
      return { worker, holding, done };
    }

    // Resolves when `count` workers wait for a permit.
    async function waiting(count: number) {
      while ((await semaphore.waiting()) < count) await sleep(10);
    }

    const crashing = start('crashing', 1);
    await crashing.holding;
    const a = start('a', 1);
    await a.holding;
    const b = start('b', 1);
    await b.holding;

    const heavy = start('heavy', 2); // All 3 permits are held, so heavy waits.
    await waiting(1);
    const c = start('c', 1); // c asks after heavy.
    await waiting(2);

    crashing.worker.kill('SIGKILL');
    await once(crashing.worker, 'exit');
    console.log('crashing was killed');

    await a.done();
    await heavy.holding; // b still holds its permit.
    await b.done();
    await c.holding;
    await heavy.done();
    await c.done();
    await log('end');
  }
  await rm(directory, { recursive: true, force: true });
}
```

Output:

```
start                        holders: 0
crashing holds 1             holders: 1
a holds 1                    holders: 2
b holds 1                    holders: 3
crashing was killed
the parent says "done" to a
heavy holds 2                holders: 3
the parent says "done" to b
c holds 1                    holders: 3
the parent says "done" to heavy
the parent says "done" to c
end                          holders: 0
```

## What the output shows

- **Three permits are the limit.** After `crashing`, `a` and `b` hold one permit each, `holders()` is 3. `heavy` and `c` wait.
- **The permit of a killed holder comes back.** `crashing` got `SIGKILL` and never gave its permit back. The kernel closed its connection to the leader, and the leader released its key. Then `a` gave its permit back, and `heavy` holds 2. `b` still holds the third permit, so `heavy` has the permits of `crashing` and `a`. The program prints no count directly after the kill: the exit of `crashing` and the grant to `heavy` come in no fixed order, so that count can be 2 or 3.
- **A waiter does not pass a waiter that asked before it.** `c` asked after `heavy`. `c` did not get the permit of `crashing` or of `a`, though it needs only one. `heavy` is at the head of the line, and it keeps the line until it holds both of its permits ([ADR 0040](../adr/0040-a-weighted-acquire-takes-its-permits-at-the-head-of-the-line.md)).
- **A weight counts the cost of the job.** When `heavy` holds 2, `b` and `heavy` hold all 3 permits. `c` gets a permit only when `b` gives its permit back.
- **A permit goes back when its block ends.** At the end, `holders()` is 0.

## Things to know

- **Each process gives the same `name` and the same `permits`.** The semaphore keeps its count in the keys `<name>/line` and `<name>/permit/0` to `<name>/permit/<permits − 1>`. A process with another `permits` uses another number of keys ([ADR 0038](../adr/0038-a-semaphore-holds-a-line-key-and-one-key-for-each-permit-through-the-mutex.md)).
- **The lock store must grant in first-come order.** A `Mutex` over another lock store, such as `SqliteStore`, does not compile as the `mutex` of a semaphore ([ADR 0041](../adr/0041-a-semaphore-takes-only-a-mutex-over-a-lock-store-that-grants-in-first-come-order.md)).
- **Each `acquire` gives a `signal`.** Give `signal: undefined` to wait until the permits are free. Give an `AbortSignal` to stop the wait. Then the call rejects with the reason of the signal and holds nothing. To try once and not wait, call `tryAcquire({ weight })`. It returns `undefined` when the permits are busy or a waiter is in the line.
- **A permit is a lease.** Its `signal` aborts with `LeaseLostError` when the lock store may grant one of its keys to another holder. Give `permit.signal` to the job, or check it, as the worker does with `permit.signal.throwIfAborted()` ([ADR 0039](../adr/0039-a-permit-is-a-handle-that-its-holder-gives-back.md)).
- **A weight larger than `permits` throws a `RangeError` at once.** It can never be granted.
- **`holders()` only shows the count.** It counts the permit keys that have a holder now, and it acquires nothing. The count can change before you read it. Do not acquire a permit because of it.
- For the whole API, see [Let a number of holders work at once](../../README.md#let-a-number-of-holders-work-at-once).
