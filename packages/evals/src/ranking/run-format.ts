import type { Run } from './run.ts';

/** A file format of runs: `parse` reads its text, and `stringify` writes the text that `parse` reads back to the same run. */
export interface RunFormat {
  parse(text: string): Run;
  stringify(run: Run): string;
}
