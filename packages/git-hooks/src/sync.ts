import type { Commit } from './commit.ts';
import { type Outcome, Step } from './step.ts';

// Runs `nx sync` on the staged commit, then stages the files that it wrote
// there and that match `stage`: the file names that the repo's sync
// generators write. `sync.applyChanges` in nx.json applies only in an
// interactive terminal, so a commit from a GUI client or an agent shell would
// miss the synced files. nx syncs the staged tree, not the working tree, so a
// file that another session edits is judged as the commit holds it. Each
// `before` target runs first, in the same snapshot: a sync generator whose
// input is gitignored generated code (a Prisma client that an OpenAPI
// analysis reads) finds it there, since the snapshot holds the commit only.
export class Sync extends Step<Commit> {
  readonly name = 'sync';
  readonly #globs: readonly string[];
  readonly #before: readonly string[];

  constructor({
    stage = ['**/tsconfig*.json'],
    before = [],
  }: { stage?: readonly string[]; before?: readonly string[] } = {}) {
    super();
    this.#globs = stage;
    this.#before = before;
  }

  async run(commit: Commit): Promise<Outcome> {
    let generated;
    try {
      generated = await commit.generate(this.#globs, async (snapshot) => {
        for (const target of this.#before) {
          // Without a style, nx prints no task output when an AI agent runs it.
          const ran = await snapshot.bin('nx', [
            'run',
            target,
            '--output-style=static-failures-only',
          ]);
          if (ran.status !== 0)
            throw new Error(
              `nx run ${target} exited with ${String(ran.status)}:\n${`${ran.stdout}${ran.stderr}`.trimEnd()}`,
            );
        }
        const { status, stdout, stderr } = await snapshot.bin('nx', ['sync']);
        if (status !== 0)
          throw new Error(
            `nx sync exited with ${String(status)}:\n${`${stdout}${stderr}`.trimEnd()}`,
          );
      });
    } catch (error) {
      // A failed sync is the step's outcome: the author reads nx's reason, not
      // a stack trace of the hook.
      if (!Error.isError(error)) throw error;
      return this.fail(error.message.trimEnd());
    }
    if (generated.kind === 'not-staged') return this.fail(generated.reason);
    if (generated.entries.length === 0)
      return this.pass('nx sync wrote nothing to stage');
    return this.pass(
      `staged what nx sync wrote: ${generated.entries.map(({ path }) => path).join(', ')}`,
    );
  }
}
