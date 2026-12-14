import type { Run } from './run.ts';

/**
 * A file format of runs: `parse` reads its text as the run of the given name,
 * as ranx's `Run.from_file(path, name=...)` names it, and `stringify` writes
 * the text that `parse` reads back, with that name, to the same run.
 */
export interface RunFormat {
  parse(text: string, options: { readonly name: string }): Run;
  stringify(run: Run): string;
}
