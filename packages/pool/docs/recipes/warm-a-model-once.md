# Recipe: Warm a model once, then start the other workers

**Use case.** A helper loads a model when it starts. The first time a helper binary runs, it compiles the model and writes it to a cache; later starts only load the cache. Apple's Vision does this. When four workers start together with an empty cache, each one compiles the model: four times the work, and the compiles compete for the same chips. `LeaderFirst` starts the first worker alone, and the others when it is ready, so they load the cache.

**What you need.** A worker with `ready()`, which settles when the helper has the model in memory.

## The steps

1. Give the worker a `ready()` that warms the helper up and settles when the model is in memory.
2. Choose `startup: new LeaderFirst()`.
3. Wait for `workers.ready()` of the `PoolWorkers` when the host must know that all workers are warm. A job does not have to wait for it: a job takes a worker that starts.

## The program

A helper compiles the model in 2 seconds when the cache is empty, and loads it in 200 ms when the cache has it. The program offers four workers twice, each time with an empty cache and a store of its own: with `Parallel` and with `LeaderFirst`. It waits until the host owns and the four workers are warm.

```ts title="warm-once.ts"
import {
  appendFile,
  mkdtemp,
  mkdtempDisposable,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import {
  Fixed,
  LeaderFirst,
  NoEviction,
  Parallel,
  PoolWorkers,
  type Startup,
  type Worker,
  WorkerKind,
} from '@zukhruf/pool';
import { Command, Coprocess } from '@zukhruf/process';

const model = new WorkerKind<unknown, unknown>({
  name: 'model',
  revision: 1,
  policy: 'standard',
  retryLimit: 0,
  expireInSeconds: 60,
});

const {
  positionals: [role, cache],
} = parseArgs({ allowPositionals: true });

if (role === 'helper') {
  // The first helper compiles the model and writes it to the cache. A helper
  // that finds the cache only loads the model.
  for await (const line of createInterface({ input: process.stdin })) {
    const model = join(cache!, 'model');
    const cached = await readFile(model, 'utf8').catch(() => undefined);
    if (cached === undefined) {
      await delay(2_000); // Compiling takes long.
      await writeFile(model, 'compiled');
      await appendFile(join(cache!, 'compiles.log'), `${process.pid}\n`);
    } else await delay(200); // Loading is short.
    process.stdout.write(`${line}\n`);
  }
} else {
  async function startHelper(cache: string): Promise<Coprocess> {
    const helper = new Command(
      process.execPath,
      [import.meta.filename, 'helper', cache],
      { name: 'model helper', env: process.env, clock: globalThis },
    );
    return new Coprocess(await helper.start());
  }

  // A worker is ready when its helper has the model in memory.
  class ModelWorker implements Worker<unknown, unknown> {
    readonly #helper: Promise<Coprocess>;

    constructor(cache: string) {
      this.#helper = startHelper(cache);
    }

    async ready(): Promise<void> {
      await (await this.#helper).request({ warm: true });
    }

    async run(input: unknown): Promise<unknown> {
      return (await this.#helper).request(input);
    }

    async exited(): Promise<unknown> {
      return (await this.#helper).process.exited;
    }

    kill(): void {
      // A helper that did not start has nothing to kill: ready() rejected
      // with its StartError.
      void this.#helper.then(
        (helper) => helper.process.signal('SIGKILL'),
        () => false,
      );
    }

    async close(): Promise<void> {
      await (await this.#helper).close();
    }
  }

  async function warm(startup: Startup) {
    const cache = await mkdtemp(join(tmpdir(), 'model-cache-'));
    const start = performance.now();
    {
      // A store of its own; a host of the computer gives computerStore(process.env).
      await using folder = await mkdtempDisposable(join(tmpdir(), 'pool-'));
      await using workers = new PoolWorkers({
        kind: model,
        store: join(folder.path, 'store.sqlite'),
        clock: globalThis,
        size: new Fixed(4),
        startup,
        eviction: new NoEviction(),
        create: () => new ModelWorker(cache),
      });
      await workers.ready();
    }
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    const compiles = (await readFile(join(cache, 'compiles.log'), 'utf8'))
      .trim()
      .split('\n').length;
    await rm(cache, { recursive: true, force: true });
    console.log(
      `${startup.constructor.name}: ${compiles} of 4 helpers compiled the model, all ready after ${seconds} s`,
    );
  }

  await warm(new Parallel());
  await warm(new LeaderFirst());
}
```

Output:

```
Parallel: 4 of 4 helpers compiled the model, all ready after 2.6 s
LeaderFirst: 1 of 4 helpers compiled the model, all ready after 2.9 s
```

## What the output shows

- With `Parallel`, each helper found the cache empty, so each one compiled the model.
- With `LeaderFirst`, the first helper compiled the model. The other three started when it was ready, found the cache, and only loaded it. They were ready 0.3 s later than with `Parallel`, and they did a quarter of the work.

## Things to know

- **The others start when the first worker settles, also when its warm-up fails.** Then each of them may compile the model. The owner starts the first slot again after the back-off ([ADR 0010](../adr/0010-an-eager-pool-starts-a-worker-again-after-its-warm-up-fails.md)).
- **A worker that the owner starts later does not wait.** A replacement after an exit, or a worker that a sizing that learns tries, starts at once: the first worker settled long before.
- **Set a time limit for the warm-up in the worker.** The owner waits for `ready()` with no time limit. See [Hold workers only while there is work](./hold-workers-only-while-there-is-work.md).
- **The startup runs when a host owns.** A standby starts no worker, so only the owner's first worker compiles the model on the computer ([ADR 0023](../adr/0023-ownership-moves-only-by-the-owners-own-act-or-its-end-and-a-standby-stays-cold.md)).
- **Startups**: `OnDemand` starts a worker only when a job needs one, `Parallel` starts all workers together, and `OrderedReady` starts them one after the other. See [Choose when the workers start](../../README.md#choose-when-the-workers-start).
