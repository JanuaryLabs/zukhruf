/**
 * The walker that `DiskWalk` runs in a child process: `node walker.js
 * [ROOT...]` walks each root breadth first and writes one JSON line of
 * `WalkEvent` for each step. A blocked fs call holds a libuv thread that
 * nothing in a process can cancel, and libuv joins its threads at exit, so only
 * a SIGKILL from outside ends a walk that a folder holds (today's `probe.ts`).
 */
import { lstat, stat } from 'node:fs/promises';

import { type Clock, ErrGroup } from '@zukhruf/async';

import { folderRefusal } from './folder-problem.ts';
import { readFolder } from './folder-tree.ts';
import type { WalkEvent } from './walk-events.ts';

/**
 * Folders read at once. Each read is one fs call at a time, so each holds at
 * most one libuv pool thread; `DiskWalk` starts the walker with
 * `UV_THREADPOOL_SIZE=64`, so a read never waits in the pool's queue and a
 * folder that makes no progress is one whose call blocks.
 */
const concurrentFolders = 32;

/** The least time between two progress events of one folder. */
const progressEveryMs = 1000;

type Folder =
  /** A root: its `stat` is a step of its visit, so a root whose `stat` blocks is an open folder. */
  | { readonly kind: 'root'; readonly path: string }
  | {
      readonly kind: 'below';
      readonly path: string;
      /** The device of the root: a folder on another one is a mount point, and the walk skips it. */
      readonly device: number;
    };

type Emit = (event: WalkEvent) => void;

async function visit(
  folder: Folder,
  found: (folder: Folder) => void,
  emit: Emit,
  clock: Clock,
): Promise<void> {
  emit({ type: 'start', path: folder.path });
  let progressedAt = clock.performance.now();
  const progressed = () => {
    const now = clock.performance.now();
    if (now - progressedAt < progressEveryMs) return;
    progressedAt = now;
    emit({ type: 'progress', path: folder.path });
  };
  try {
    let device;
    if (folder.kind === 'root') device = (await stat(folder.path)).dev;
    else {
      device = folder.device;
      if ((await lstat(folder.path)).dev !== device) return;
    }
    const listing = await readFolder(folder.path, progressed);
    for (const path of listing.folders) found({ kind: 'below', path, device });
    emit({
      type: 'listed',
      path: folder.path,
      candidates: [...listing.candidates],
      configured: listing.configured,
      onlyFolders: listing.onlyFolders,
      unreadable: [...listing.unreadable],
    });
  } catch (error) {
    const refusal = folderRefusal(error);
    if (refusal !== 'absent')
      emit({ type: 'refused', path: folder.path, code: refusal });
  } finally {
    emit({ type: 'done', path: folder.path });
  }
}

async function walk(
  roots: readonly string[],
  emit: Emit,
  clock: Clock,
): Promise<void> {
  const queue: Folder[] = roots.map((path) => ({ kind: 'root', path }));
  let head = 0;
  const next = (): Folder | undefined => {
    const folder = queue[head];
    if (folder === undefined) return undefined;
    head += 1;
    if (head > 4096 && head * 2 > queue.length) {
      queue.splice(0, head);
      head = 0;
    }
    return folder;
  };

  await ErrGroup.run(
    { limit: concurrentFolders, signal: undefined },
    async (group) => {
      const work = async () => {
        for (let folder = next(); folder !== undefined; folder = next())
          await visit(folder, found, emit, clock);
      };
      const found = (folder: Folder) => {
        queue.push(folder);
        group.tryGo(work);
      };
      while (head < queue.length && group.tryGo(work)) {
        // Starts a worker for each root, up to the limit.
      }
    },
  );
}

// The walker is a program of its own, so it gives its own clock.
await walk(
  process.argv.slice(2),
  (event) => {
    process.stdout.write(`${JSON.stringify(event)}\n`);
  },
  globalThis,
);
