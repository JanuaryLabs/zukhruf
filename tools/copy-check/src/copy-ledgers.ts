import { glob, readFile } from 'node:fs/promises';
import { join } from 'node:path';

interface Line {
  text: string;
  /** The code spans of the line: each text between backticks. */
  spans: readonly string[];
  /** The line names files and no copy: no code span but files, and no test title in quotes. */
  wholeFiles: boolean;
}

/** A span that is a file path, such as `src/a.ts` or `packages/a/src/a.test.ts`. */
const FILE = /^[\w@./-]+\.\w+$/;

/**
 * The copy ledgers of a workspace. One line of a ledger is one record: a table
 * row, a `Places:` line or an `a → b` line. A line records a copy when it names
 * both files and the copy: one of the names the copy goes by, such as its
 * helper, a declaration it spans or the title of its test. A line that names
 * only files, with no other code span and no test title in quotes, says that
 * one file is a copy of the other as a whole, so it records each copy between
 * them. A line about another copy between the
 * same two files records nothing else.
 */
export class CopyLedgers {
  readonly #lines: readonly Line[];

  private constructor(lines: readonly Line[]) {
    this.#lines = lines;
  }

  static async read(workspace: string): Promise<CopyLedgers> {
    const lines: Line[] = [];
    for await (const ledger of glob('**/docs/copied-*.md', {
      cwd: workspace,
      exclude: (name) => name === 'node_modules',
    })) {
      const text = await readFile(join(workspace, ledger), 'utf8');
      for (const line of text.split('\n')) {
        const spans = Array.from(
          line.matchAll(/`([^`]+)`/g),
          ([, span]) => span ?? '',
        );
        lines.push({
          text: line,
          spans,
          wholeFiles:
            spans.every((span) => FILE.test(span)) && !/"[^"]+"/.test(line),
        });
      }
    }
    return new CopyLedgers(lines);
  }

  records(first: string, second: string, names: Iterable<string>): boolean {
    const words = Array.from(names, (name) => asWord(name));
    return this.#lines.some(
      ({ text, spans, wholeFiles }) =>
        spans.some((span) => this.#names(span, first)) &&
        spans.some((span) => this.#names(span, second)) &&
        (wholeFiles || words.some((word) => word.test(text))),
    );
  }

  /** A ledger writes a path from the folder that its text names, so the end of the path counts. */
  #names(name: string, file: string): boolean {
    return file === name || file.endsWith(`/${name}`);
  }
}

/** A name as a whole word, so `open` is not named by `openStore`. */
function asWord(name: string): RegExp {
  return new RegExp(
    `(?<![\\w$#])${name.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`,
  );
}
