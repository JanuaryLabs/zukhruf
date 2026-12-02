# Recipe: Fetch many items with a limit, and stop them all at the first failure

**Use case.** A caller fetches or scores many items over HTTP, at most N at a time: for example one call to a scoring service for each article of a feed. When one call fails, the other calls must stop, no new call may start, and the caller must get the failure. With `Promise.all`, the failure comes at once, while the other calls still run and take their HTTP connections. At least six places of our repos write this by hand, and one of them forgot the stop: after one worker of finetuning's `collect.ts` fails, the others keep taking jobs (#4540, #6930). An error group, `ErrGroup`, does the job in one call ([ADR 0020](../adr/0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md)).

**What you need.** An `ErrGroup`, a `limit` for the works that run at once, and a work that gives its `signal` to `fetch`.

## The steps

1. Write one work for one item. Give the work's `signal` to `fetch`, so that an abort of the group closes the request.
2. Call `ErrGroup.run({ limit, signal }, body)`. Give `signal: undefined` when the caller cannot cancel.
3. In the body, call `await group.go((signal) => work(item, signal))` for each item. `go` waits for a free place, so the loop takes the next item only then.
4. Catch the failure around `ErrGroup.run`. The run rejects only after every work has settled.
5. When you need one result for each item, call `ErrGroup.map(items, { limit, signal }, (item, signal) => work(item, signal))` in place of `run`. It resolves with the results in input order.

## The program

The program starts a scoring service with `node:http` on a free port. It fetches four articles with a limit of 2, and the second article fails with HTTP 500. Then it fetches three other articles with `ErrGroup.map`, where the first article is the slowest. At the end, it closes the server.

```ts title="score.ts"
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { ErrGroup } from '@zukhruf/async';

// A scoring service: /score?id=slow&ms=200 answers the score of `slow` after
// 200 ms. The id `bad` fails with HTTP 500.
const scoreOf: Record<string, number> = { slow: 7, fast: 3, quickest: 9 };
const firstClosed = Promise.withResolvers<string>();
const server = createServer(async (request, response) => {
  const url = new URL(request.url!, 'http://localhost');
  const id = url.searchParams.get('id')!;
  const ms = Number(url.searchParams.get('ms'));
  response.on('close', () => {
    if (!response.writableFinished) firstClosed.resolve(id);
  });
  await delay(ms);
  if (response.destroyed) return;
  if (id === 'bad') response.writeHead(500).end();
  else response.end(String(scoreOf[id] ?? 1));
});
server.listen(0);
await once(server, 'listening');
const { port } = server.address() as AddressInfo;

interface Article {
  id: string;
  ms: number;
}

// One work: fetch the score of one article, with the group's signal.
async function score(article: Article, signal: AbortSignal): Promise<number> {
  console.log(`${article.id}: start`);
  try {
    const response = await fetch(
      `http://localhost:${port}/score?id=${article.id}&ms=${article.ms}`,
      { signal },
    );
    if (!response.ok)
      throw new Error(`score of ${article.id}: HTTP ${response.status}`);
    const value = Number(await response.text());
    console.log(`${article.id}: done, ${value}`);
    return value;
  } catch (error) {
    if (signal.aborted && error === signal.reason)
      console.log(`${article.id}: stopped by the group's signal`);
    else console.log(`${article.id}: failed, ${(error as Error).message}`);
    throw error;
  }
}

// 1. A failure stops the other works, and the run rejects after they stopped.
console.log('--- run, limit 2, one article fails');
const feed: Article[] = [
  { id: 'first', ms: 300 },
  { id: 'bad', ms: 50 },
  { id: 'third', ms: 300 },
  { id: 'fourth', ms: 300 },
];
try {
  await ErrGroup.run({ limit: 2, signal: undefined }, async (group) => {
    for (const article of feed)
      await group.go(async (signal) => {
        await score(article, signal);
      });
  });
} catch (error) {
  console.log(`run rejected: ${(error as Error).message}`);
}
console.log(
  `server: the client closed the request for ${await firstClosed.promise}`,
);

// 2. map gives the results in input order, not in the order the works end.
console.log('--- map, limit 2, no failure');
const scores = await ErrGroup.map(
  [
    { id: 'slow', ms: 200 },
    { id: 'fast', ms: 20 },
    { id: 'quickest', ms: 10 },
  ],
  { limit: 2, signal: undefined },
  (article, signal) => score(article, signal),
);
console.log(`map resolved: ${JSON.stringify(scores)}`);

server.closeAllConnections();
server.close();
await once(server, 'close');
```

Output:

```
--- run, limit 2, one article fails
first: start
bad: start
bad: failed, score of bad: HTTP 500
first: stopped by the group's signal
run rejected: score of bad: HTTP 500
server: the client closed the request for first
--- map, limit 2, no failure
slow: start
fast: start
fast: done, 3
quickest: start
quickest: done, 9
slow: done, 7
map resolved: [7,3,9]
```

## What the output shows

- **The failure stopped the other work.** `bad` failed after 50 ms, while `first` still waited for its answer of 300 ms. The failure aborted the group's signal, so the `fetch` of `first` rejected with the group's reason, and the server saw that the client closed the request for `first`.
- **No new work started.** `third` and `fourth` never printed `start`. After the abort, `go` rejects with the group's reason, so the loop of the body ended ([ADR 0021](../adr/0021-the-first-failure-of-an-error-group-aborts-one-shared-signal-and-the-run-rejects-with-that-failure-as-it-is.md)).
- **The failure came last.** `run rejected` comes after `first: stopped by the group's signal`. The run settles only when the body and every work have settled, so no work of the group runs after the catch (`src/err-group.test.ts`, "the run rejects only after the works that the failure aborted have settled").
- **The failure came as it is.** The run rejected with the `Error` that `bad` threw, not with a wrapper or an `AbortError`. `first` rethrew the group's reason, and the group counts that as no failure.
- **`map` keeps the input order.** `fast` and `quickest` were done before `slow`, but the result is `[7,3,9]`: the scores of `slow`, `fast` and `quickest`, in the order of the input (`src/err-group.test.ts`, "map resolves with the results in input order when the works end out of order").
- **`map` holds the limit too.** `quickest` started only after `fast` was done and freed a place. `map` reads the next item only when a place is free.

## Things to know

- **Give the signal to the I/O of each work.** A work that ignores its signal keeps the run pending until it ends. Here, `fetch` takes the signal, so an abort closes the HTTP request at once ([README](../../README.md#run-works-with-a-limit-and-stop-them-all-at-the-first-failure-with-an-error-group)).
- **A caller's cancel waits for every work too.** When the caller's `signal` aborts, every work sees the abort, the run waits for every work, and then rejects with `signal.reason`. To stop only your wait at once, cancel the wait with `untilAborted(ErrGroup.run(…), signal)`; the works then go on ([ADR 0020](../adr/0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md)).
- **The group never waits on time.** To limit the time of the run, give the signal of a `timeout` as `signal` ([ADR 0006](../adr/0006-a-timeout-is-a-signal-on-the-clock-that-the-caller-gives.md)).
- **`group.stop()` ends the group early with no failure**, for example when the goal is met. The run resolves once every work has settled.
- **`go` resolves when its work started, not when it ended.** To wait for the works, wait for the run. A `go` or `tryGo` after the run settled is a bug: a plain `Error`, and the work never starts (`src/err-group.test.ts`).
