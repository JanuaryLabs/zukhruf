import { extname, join } from 'node:path';

import type { Clock } from '@zukhruf/async';
import { Command, type Environment, ExitError } from '@zukhruf/process';

import type { Discoverer, DiscoveryProblem, Finding } from './finding.ts';
import { refusalProblem } from './folder-problem.ts';
import { groupTree } from './folder-tree.ts';
import { walkEvent } from './walk-events.ts';

/**
 * The walker beside this module: `walker.ts` when Node runs the package from
 * its source, `walker.js` when it runs from `dist`. A host that bundles the
 * package emits this file as a second entry beside its bundle.
 */
const walker = join(
  import.meta.dirname,
  `walker${extname(import.meta.filename)}`,
);

/**
 * An open folder that made no progress for this long is blocked: slow is not
 * stuck, so a folder whose entries still answer one by one is never blocked
 * however long it stays open (today's `probe.ts:21`).
 */
const blockedAfterMs = 15_000;

/** How often the walk checks whether every open folder is blocked. */
const checkEveryMs = 1000;

/**
 * The models anywhere under `roots`, as loose claims: a walk of each root,
 * breadth first, in a child process that the package can kill, grouped as
 * model folders and single files. A folder on another device than its root is
 * a mount point and is skipped; a root that is not there is skipped. When
 * every open folder has made no progress for 15 s on the clock, the walk ends
 * and each of them is a `folder-blocked` problem.
 */
export class DiskWalk implements Discoverer {
  readonly name = 'disk-walk';
  readonly #roots: readonly string[];
  readonly #clock: Clock;
  readonly #env: Environment;

  constructor(input: {
    readonly roots: readonly string[];
    readonly clock: Clock;
    readonly env: Environment;
  }) {
    this.#roots = input.roots;
    this.#clock = input.clock;
    this.#env = input.env;
  }

  async *discover(signal: AbortSignal): AsyncGenerator<Finding> {
    signal.throwIfAborted();
    const clock = this.#clock;
    const command = new Command(process.execPath, [walker, ...this.#roots], {
      name: 'walker',
      env: { ...this.#env, UV_THREADPOOL_SIZE: '64' },
      clock,
    });
    await using child = await command.start({ stdin: 'ignore' });

    /** Each open folder and the time on the clock it last made progress. */
    const open = new Map<string, number>();
    const candidates: string[] = [];
    const configured = new Set<string>();
    const onlyFolders = new Set<string>();
    const problems: DiscoveryProblem[] = [];
    const killed = new AbortController();
    const kill = () => {
      killed.abort();
      child.signal('SIGKILL', { to: 'group' });
    };
    signal.addEventListener('abort', kill, { once: true });
    // An abort while the walker started has no listener to reach.
    if (signal.aborted) kill();
    let timer: unknown;
    let blocked: readonly DiscoveryProblem[] = [];
    const check = () => {
      const now = clock.performance.now();
      const stalled =
        open.size > 0 &&
        open
          .values()
          .every((progressedAt) => now - progressedAt >= blockedAfterMs);
      if (stalled) {
        blocked = Array.from(open, ([path, progressedAt]) => ({
          kind: 'folder-blocked',
          discoverer: this.name,
          path,
          seconds: Math.round((now - progressedAt) / 1000),
        }));
        kill();
      } else timer = clock.setTimeout(check, checkEveryMs);
    };
    timer = clock.setTimeout(check, checkEveryMs);

    try {
      for await (const line of child.lines()) {
        let json: unknown;
        try {
          json = JSON.parse(line);
        } catch (error) {
          // A SIGKILL can cut the walker's last line; the lines before it stand.
          if (killed.signal.aborted && error instanceof SyntaxError) break;
          throw error;
        }
        const event = walkEvent.parse(json);
        switch (event.type) {
          case 'start':
          case 'progress': {
            open.set(event.path, clock.performance.now());
            break;
          }
          case 'done': {
            open.delete(event.path);
            break;
          }
          case 'listed': {
            candidates.push(...event.candidates);
            if (event.configured) configured.add(event.path);
            if (event.onlyFolders) onlyFolders.add(event.path);
            for (const { path, code } of event.unreadable)
              problems.push(refusalProblem(code, this.name, path, 'file'));
            break;
          }
          case 'refused': {
            problems.push(
              refusalProblem(event.code, this.name, event.path, 'folder'),
            );
            break;
          }
        }
      }
      const end = await child.ended;
      if (!killed.signal.aborted && end.exitCode !== 0)
        throw new ExitError('walker', { ...end, stderr: child.stderrTail() });
      // A walker that exits with 0 has finished every folder, also when the
      // check ran before its last lines were read.
      if (end.exitCode !== 0) problems.push(...blocked);
    } finally {
      clock.clearTimeout(timer);
      signal.removeEventListener('abort', kill);
    }
    signal.throwIfAborted();

    yield* problems;
    // A listing's order is the file system's; the walk's is the same everywhere.
    const tree = {
      candidates: candidates.toSorted(),
      configured,
      onlyFolders,
      problems: [],
    };
    for (const { id, parts } of await groupTree(tree, signal))
      yield { kind: 'stored', source: 'disk walk', id, claim: 'loose', parts };
  }
}
