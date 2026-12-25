# Recipe: Delete the outputs of a removed stage

**Use case.** An evaluation ranks documents with several systems, one stage for each, and one stage scores every ranking. You drop a system. Its ranking stage is no longer declared, and the score stage is still declared but no longer lists the system's score file. Both files stay on the disk, and a report that reads `scores/*.txt` still shows the system. The score is free to make again. The ranking came from a paid model, and you want to keep it.

**What you need.** A `Pipeline`, and a removal policy for each stage.

## The steps

1. Give each stage a `removalPolicy`: `'delete'` when its outputs are free to make again, `'retain'` when they are not.
2. Run the pipeline. The lock records each policy.
3. Remove a system from the list.
4. List what a prune would delete with `planPrune`.
5. Call `prune`.

## The program

The program takes a command and the systems to declare. When you leave a system out, its `rank` stage is undeclared, and the `score` stage lists one output less.

```ts title="evaluate.ts"
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Pipeline, type Stage } from '@zukhruf/incremental';

const root = import.meta.dirname;

async function write(path: string, text: string): Promise<void> {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

const rankingOf = (system: string) => `rankings/${system}.txt`;
const scoreOf = (system: string) => `scores/${system}.txt`;

function rank(system: string): Stage {
  return {
    name: `rank:${system}`,
    trigger: 'automatic',
    removalPolicy: 'retain', // stands for a paid model
    inputs: [],
    outputs: [rankingOf(system)],
    definition: { system },
    code: [new URL(import.meta.url)],
    run: () => write(rankingOf(system), `${system}: d1 d2 d3\n`),
  };
}

function score(systems: readonly string[]): Stage {
  return {
    name: 'score',
    trigger: 'automatic',
    removalPolicy: 'delete', // free to make again
    inputs: systems.map(rankingOf),
    outputs: systems.map(scoreOf),
    definition: { measure: 'length' },
    code: [new URL(import.meta.url)],
    run: async () => {
      for (const system of systems) {
        const text = await readFile(join(root, rankingOf(system)), 'utf8');
        await write(scoreOf(system), `${text.length}\n`);
      }
    },
  };
}

const [command, ...systems] = process.argv.slice(2);
const pipeline = new Pipeline({
  root,
  lock: 'evaluate.lock.json',
  stages: [...systems.map(rank), score(systems)],
});

switch (command) {
  case 'run':
    for await (const event of pipeline.run())
      console.log(event.type, event.stage);
    break;
  case 'plan-prune':
    console.log(String(await pipeline.planPrune()));
    break;
  case 'prune':
    for await (const event of pipeline.prune())
      if (event.type === 'file')
        console.log(event.file.action, event.file.path);
      else console.log(event.type, event.stage);
    break;
  default:
    throw new Error('Usage: evaluate.ts run|plan-prune|prune <system>...');
}
```

Declare two systems and run them. Then leave `dense` out:

```sh
node evaluate.ts run bm25 dense
node evaluate.ts run bm25
node evaluate.ts plan-prune bm25
node evaluate.ts prune bm25
```

Output:

```
$ node evaluate.ts run bm25 dense
start rank:bm25
done rank:bm25
start rank:dense
done rank:dense
start score
done score
$ node evaluate.ts run bm25
skip rank:bm25
start score
done score
$ node evaluate.ts plan-prune bm25
rank:dense: retain "rankings/dense.txt"
score: delete "scores/dense.txt"
$ node evaluate.ts prune bm25
retain rank:dense
delete scores/dense.txt
```

## What the output shows

- **`run`** with `bm25` alone skips `rank:bm25` and runs `score`, because the files that `score` reads and writes changed. It deletes nothing. The lock keeps the entry of `rank:dense`, and the new entry of `score` has `scores/dense.txt` in `formerOutputs`.
- **`planPrune`** gives a `PrunePlan` and writes nothing. The program prints its `toString()`. Its `steps` are the same as data:

  ```ts
  [
    {
      stage: 'rank:dense',
      entry: 'keep',
      policy: 'retain',
      retained: ['rankings/dense.txt'],
    },
    {
      stage: 'score',
      entry: 'keep',
      policy: 'delete',
      files: [{ action: 'delete', path: 'scores/dense.txt' }],
    },
  ];
  ```

- **`prune`** gives a stream of events: `retain` for `rank:dense`, then `file` for `scores/dense.txt`. `score` is still declared, so its entry stays and there is no `forget` event.

## Things to know

- **A run never deletes.** The host decides when to prune, such as in a command of its own.
- **A prune also works before the run.** The lock still lists `scores/dense.txt` as an output of `score`, and `score` no longer declares it, so the prune deletes it.
- **You can prune some stages only.** `pipeline.prune({ targets: ['score'] })` leaves each other stage as it is. Use it when a stage is out of the list only for now. A target with nothing to prune is an `UnknownTargetError`, which lists the stages that have something.
- **A file that you edited stays.** Its bytes differ from the lock, so its step has `{ action: 'leave', path, why: 'modified' }`, and its record stays too. A file that a failed run wrote looks the same. Delete the file by hand, and the next prune drops the record.
- **A file that another stage uses stays.** When you rename a `delete` stage and it writes the same path, the step of the old name has `{ action: 'leave', path, why: 'used', by }`. The old entry goes at the first prune after the new name has run.
- **Names that differ only in letter case count as one,** also on a disk that tells them apart. So an old `o/X.txt` beside a declared `o/x.txt` stays as `used` at each prune: delete it by hand.
- **A file that a stage runs as code stays too.** When a stage wrote a module that another stage imports, the step has `why: 'used'`.
- **The next prune completes a prune that was killed.** A file named `.prune-…` in an output folder is one that the killed prune was about to delete. `planPrune` lists it, `prune` deletes it, and no stage reads it as an input. When a stage in the list uses it, by its old path or through a link, it stays with `why: 'used'`: delete it by hand, or rename it to that path when the file there is gone.
- **A symbolic link does not fool a prune.** It follows each path as the disk does. A file outside the pipeline's folder stays, with `why: 'outside'`, and a file that a stage uses under another name stays, with `why: 'used'`. So does a file that a link in an output folder of a declared stage leads to. This holds also when a folder becomes a link while the prune runs.
- **A retained stage does not pay again when it comes back.** Its files and its entry stay, so `run bm25 dense` skips `rank:dense` and runs `score`.
- **A retained stage also keeps what it read.** After you remove it, each file that its last run read stays, also one that a glob matched.
- **You delete a retained output by hand.** Delete `rankings/dense.txt`, then call `pipeline.prune({ targets: ['rank:dense'] })`, which drops the entry. A prune with no targets never does. When an output of the stage is a link to that file, delete the link too, unless a declared stage goes through it: a link that leads to nothing, or to a folder, is still on the disk. While the file is there, its entry stays, also when a `delete` stage wrote the same file.
- **A prune that cannot decide a file deletes nothing.** It decides every file before it deletes the first one, so a file that it may not read ends it with each file still there. An error that first appears after that, at the second look, ends the prune too, and then the files before it are gone; the stage it was at keeps its records.
- **Give each lock its own output folder and its own list of stages.** A prune does not see the stages of another lock, and takes the stages of another list on the same lock as undeclared.
- **A lock from before the removal policy is refused.** A lock of format 1 or 2 is a `LockFileError`, whose message says `is of format 2, and this version of the package reads only format 3`. No stage runs and nothing is deleted. Convert the lock once, as ["Commit the lock file"](../../README.md#commit-the-lock-file) says for each format, or delete it, and every stage runs again.
- **A prune sees only what the lock records.** It never lists a file that a stage writes and does not declare as an output.
