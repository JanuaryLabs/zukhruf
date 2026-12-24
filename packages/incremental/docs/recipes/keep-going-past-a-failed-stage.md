# Recipe: Keep going past a failed stage

> **Design for review.** This recipe is the API on paper of [ADR 0014](../adr/0014-a-run-keeps-going-past-a-failed-stage-only-when-the-host-asks.md) (backlog #10153, 2026-12-24). `failurePolicy`, the events `failed` and `upstream-failed`, and `StagesFailedError` are not built, so the program does not run yet, and the recipe has no output block.

**Use case.** An evaluation ranks documents with two systems and scores each ranking. A last stage compares the scores. The system `dense` needs a server, and its address is not set on this machine. The run stops at `dense`, so `bm25` gets no score, though it needs no server.

**What you need.** A `Pipeline`, and the failure policy `keep-going`.

## The steps

1. Call `run` with `failurePolicy: 'keep-going'`.
2. Read the events. `failed` brings the error of a stage. `upstream-failed` names a stage that did not start, and the failed stages upstream of it.
3. Catch `StagesFailedError`, and end the program with a status that is not 0.
4. Repair what failed, and run again.

## The program

`rank:dense` throws when `EMBEDDING_URL` is not set. `rank:bm25` and `score:bm25` read nothing from it.

```ts title="evaluate.ts"
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Pipeline, type Stage, StagesFailedError } from '@zukhruf/incremental';

const root = import.meta.dirname;
const systems = ['dense', 'bm25'];

const rankingOf = (system: string) => `rankings/${system}.txt`;
const scoreOf = (system: string) => `scores/${system}.txt`;
const read = (path: string) => readFile(join(root, path), 'utf8');

async function write(path: string, text: string): Promise<void> {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

function rank(system: string): Stage {
  return {
    name: `rank:${system}`,
    trigger: 'automatic',
    removalPolicy: 'delete',
    inputs: [],
    outputs: [rankingOf(system)],
    definition: { system },
    code: [new URL(import.meta.url)],
    run: async () => {
      if (system === 'dense' && process.env['EMBEDDING_URL'] === undefined)
        throw new Error('EMBEDDING_URL is not set');
      await write(rankingOf(system), `${system}: d1 d2 d3\n`);
    },
  };
}

function score(system: string): Stage {
  return {
    name: `score:${system}`,
    trigger: 'automatic',
    removalPolicy: 'delete',
    inputs: [rankingOf(system)],
    outputs: [scoreOf(system)],
    definition: { measure: 'length' },
    code: [new URL(import.meta.url)],
    run: async () => {
      const ranking = await read(rankingOf(system));
      await write(scoreOf(system), `${ranking.length}\n`);
    },
  };
}

const compare: Stage = {
  name: 'compare',
  trigger: 'automatic',
  removalPolicy: 'delete',
  inputs: systems.map(scoreOf),
  outputs: ['comparison.txt'],
  definition: {},
  code: [new URL(import.meta.url)],
  run: async () => {
    const scores = await Promise.all(systems.map(scoreOf).map(read));
    await write('comparison.txt', scores.join(''));
  },
};

const pipeline = new Pipeline({
  root,
  lock: 'evaluate.lock.json',
  stages: [...systems.map(rank), ...systems.map(score), compare],
});

try {
  for await (const event of pipeline.run({ failurePolicy: 'keep-going' }))
    switch (event.type) {
      case 'failed':
        console.error(event.error.message, event.error.cause);
        break;
      case 'upstream-failed':
        console.log(event.type, event.stage, 'after', event.failed.join(', '));
        break;
      default:
        console.log(event.type, event.stage);
    }
} catch (error) {
  if (!(error instanceof StagesFailedError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
```

Run it without the address. Then set the address and run it again:

```sh
node evaluate.ts
EMBEDDING_URL=http://localhost:8080 node evaluate.ts
```

## What each call returns

This is what the design says, not the output of a run.

| Stage         | The first run                         | The second run  |
| ------------- | ------------------------------------- | --------------- |
| `rank:dense`  | `start`, `failed`                     | `start`, `done` |
| `rank:bm25`   | `start`, `done`                       | `skip`          |
| `score:dense` | `upstream-failed`, after `rank:dense` | `start`, `done` |
| `score:bm25`  | `start`, `done`                       | `skip`          |
| `compare`     | `upstream-failed`, after `rank:dense` | `start`, `done` |

- **The first run** then ends with a `StagesFailedError`. Its `message` is `1 stage failed`. Its `errors` has one `StageFailedError`, whose `stage` is `rank:dense` and whose `cause` is the error that the stage threw. The program exits with 1. The lock has the entries of `rank:bm25` and `score:bm25`.
- **The second run** ends with no error, and the lock has all five entries.

## Things to know

- **A run stops at the first failed stage unless you ask.** Without `failurePolicy`, the stream ends with the `StageFailedError` of that stage. It gives no `failed` and no `upstream-failed` event, and its type has neither.
- **Print each failure in one place.** This program prints each `failed` event, so at the end it prints only the message of the `StagesFailedError`, which is the count.
- **You decide which failures to go past.** Leave the loop at a `failed` event, and no later stage starts. Iterate the stream of `run` itself: an operator that buffers, such as `filter` or `find`, lets more stages start. When your stages throw a `NotReadyError` of your own for what a person can repair, this stops at any other failure:

  ```ts
  if (event.type === 'failed' && !(event.error.cause instanceof NotReadyError))
    throw event.error;
  ```

- **You can stop after some failures.** Count the `failed` events and leave the loop at your limit. A `break` ends the stream with no error, so set the exit status yourself.
- **`upstream-failed` is not `skip`.** A `skip` says that the stage is up to date. The files of an `upstream-failed` stage are those of an earlier run, or are not there.
- **The next run starts a failed stage again, unless its files are as recorded.** The content decides ([ADR 0005](../adr/0005-a-stage-is-stale-when-a-content-fingerprint-of-what-it-used-changed.md)). A stage that wrote the recorded bytes again and then threw gives `skip`, when nothing else changed.
- **The next run checks each stage that did not start.** One that has an entry in the lock does not run when the repaired stage writes the same bytes as before (`cutoff`).
- **An abort still stops the run at once.** The stream ends with the signal's reason, not with a `StagesFailedError`.
- **A broken pipeline is not a failed stage.** A lock that cannot be written, or a code module that does not parse, ends the run under both policies ([ADR 0014](../adr/0014-a-run-keeps-going-past-a-failed-stage-only-when-the-host-asks.md), point 8).
