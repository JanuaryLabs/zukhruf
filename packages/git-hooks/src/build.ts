import { runTasks } from './nx-tasks.ts';
import type { Push } from './push.ts';
import { MissingLockfileError } from './snapshot/snapshots.ts';
import { type Outcome, Step } from './step.ts';

export interface BuildOptions {
  // The nx targets to run on all projects.
  readonly targets?: readonly string[];
  // The number of tasks that nx runs at the same time.
  readonly parallel?: number;
  // More environment variables for nx, over NODE_ENV=production. They never
  // reach npm: with NODE_ENV=production, npm does not install the
  // devDependencies.
  readonly env?: Readonly<Record<string, string>>;
}

type Built =
  | { readonly kind: 'built'; readonly line: string }
  | { readonly kind: 'failed'; readonly lines: readonly string[] };

// Builds each pushed commit with the production configuration of nx and
// NODE_ENV=production, in a snapshot of the commit, never in the working
// tree: an edit that is not committed is not in the push, so it cannot stop a
// good push or hide a broken one. A commit is built one time, also when the
// push sends it to more than one ref, and only when the remote does not have
// it.
export class Build extends Step<Push> {
  readonly name = 'build';
  readonly #targets: readonly string[];
  readonly #parallel: number | undefined;
  readonly #env: Readonly<Record<string, string>>;

  constructor({ targets = ['build'], parallel, env = {} }: BuildOptions = {}) {
    super();
    this.#targets = targets;
    this.#parallel = parallel;
    this.#env = { NODE_ENV: 'production', ...env };
  }

  async run(push: Push): Promise<Outcome> {
    const fresh = new Map<string, boolean>();
    for (const update of push.updates)
      if (update.kind !== 'delete')
        fresh.set(
          update.head,
          (fresh.get(update.head) ?? false) || update.base !== update.head,
        );
    // git gives the hook no line for a ref that the remote has at the local
    // commit, so an up-to-date push has no ref update at all.
    if (push.updates.length === 0)
      return this.skip('skipped: the push sends no commit');
    if (fresh.size === 0)
      return this.skip('skipped: the push only deletes refs');
    const lines: string[] = [];
    let built = false;
    for (const [head, isNew] of fresh) {
      if (!isNew) {
        lines.push(`skipped: the remote already has ${head.slice(0, 7)}`);
        continue;
      }
      const result = await this.#build(push, head);
      if (result.kind === 'failed')
        return this.fail([...lines, ...result.lines].join('\n'));
      lines.push(result.line);
      built = true;
    }
    return built ? this.pass(lines.join('\n')) : this.skip(lines.join('\n'));
  }

  async #build(push: Push, head: string): Promise<Built> {
    const short = head.slice(0, 7);
    try {
      const snapshot = await push.snapshot(head, { packages: true });
      const run = await runTasks(
        snapshot,
        [
          'run-many',
          `--targets=${this.#targets.join(',')}`,
          '--configuration=production',
          ...(this.#parallel === undefined
            ? []
            : [`--parallel=${this.#parallel}`]),
        ],
        // The pre-push hook holds build.lock, so no other run waits here.
        { env: this.#env, waiting: () => {} },
      );
      if (run.kind === 'failed')
        return {
          kind: 'failed',
          lines: [`${short}: ${run.headline}`, ...run.details],
        };
      const projects = new Set(run.tasks.map((task) => task.projectName));
      const cached = run.tasks.filter(
        (task) => task.cacheStatus !== 'cache-miss',
      );
      return {
        kind: 'built',
        line: `${short}: built ${projects.size} projects, ${cached.length} of ${run.tasks.length} tasks from cache`,
      };
    } catch (error) {
      if (error instanceof MissingLockfileError)
        return {
          kind: 'failed',
          lines: [
            `${short} has no package-lock.json; Build works with npm workspaces`,
          ],
        };
      if (!Error.isError(error)) throw error;
      return {
        kind: 'failed',
        lines: [`${short}: ${error.message.trimEnd()}`],
      };
    }
  }
}
