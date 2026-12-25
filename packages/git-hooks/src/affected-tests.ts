import type { Commit } from './commit.ts';
import { runTasks } from './nx-tasks.ts';
import { MissingLockfileError } from './snapshot/snapshots.ts';
import { type Outcome, Step } from './step.ts';

export interface AffectedTestsOptions {
  // The nx targets to run on each project that the staged changes affect.
  readonly targets?: readonly string[];
}

// Runs the tests of each nx project that the staged changes affect, with
// `nx affected`, in the snapshot of the staged commit, never in the working
// tree: an edit that is not staged is not in the commit, so it cannot stop a
// good commit or hide a broken one. nx judges the staged paths, as Codegen's
// `when` does, so a project that depends on a changed project runs its tests
// too.
export class AffectedTests extends Step<Commit> {
  readonly name = 'test';
  readonly #targets: readonly string[];

  constructor({ targets = ['test'] }: AffectedTestsOptions = {}) {
    super();
    this.#targets = targets;
  }

  async run(commit: Commit): Promise<Outcome> {
    const changes = await commit.changes();
    // nx affected without --files judges the diff from a base, so a commit
    // that changes no file must not reach it.
    if (changes.length === 0)
      return this.skip('skipped: the commit changes no file');
    let run;
    try {
      const snapshot = await commit.snapshot({ packages: true });
      run = await runTasks(
        snapshot,
        [
          'affected',
          `--targets=${this.#targets.join(',')}`,
          `--files=${changes.map(({ path }) => path).join(',')}`,
        ],
        // A step has no line for a notice, so a commit waits in silence while
        // another commit of the repo runs its tests.
        { waiting: () => {} },
      );
    } catch (error) {
      if (error instanceof MissingLockfileError)
        return this.fail(
          'the staged commit has no package-lock.json; AffectedTests works with npm workspaces',
        );
      // A failed snapshot is the step's outcome: the author reads its reason,
      // not a stack trace of the hook.
      if (!Error.isError(error)) throw error;
      return this.fail(error.message.trimEnd());
    }
    if (run.kind === 'failed')
      return this.fail([run.headline, ...run.details].join('\n'));
    if (run.tasks.length === 0)
      return this.skip(
        `skipped: no affected project has the target ${this.#targets.join(' or ')}`,
      );
    const projects = new Set(run.tasks.map((task) => task.projectName));
    const cached = run.tasks.filter(
      (task) => task.cacheStatus !== 'cache-miss',
    );
    return this.pass(
      `ran ${this.#targets.join(', ')} on ${projects.size} projects, ${cached.length} of ${run.tasks.length} tasks from cache`,
    );
  }
}
