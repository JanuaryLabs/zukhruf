import { type Tree, parseJson } from '@nx/devkit';
import { applyEdits, modify } from 'jsonc-parser';

import { ranInit } from './workspace.ts';

const path = 'tsconfig.base.json';
const and = new Intl.ListFormat('en', { type: 'conjunction' });

/** A compiler option as the tsconfig.base.json of init has it. */
export interface CompilerOption {
  name: string;
  value: boolean;
  /** What a repo that sets the other value gets, which ends its next step: "the compiler then …". */
  otherwise: string;
}

interface Tsconfig {
  compilerOptions?: Record<string, unknown>;
}

/**
 * Gives the root tsconfig.base.json of a repo whose nx.json init wrote each of
 * `options` that it lacks, for the migration `migration`. A value that is
 * there stays, and the other value is a next step. A repo with no
 * tsconfig.base.json gets none. The options go into the text of the file, so
 * its comments and its formatting stay.
 */
export function addCompilerOptions(
  tree: Tree,
  migration: string,
  options: readonly CompilerOption[],
): { nextSteps: string[] } {
  const before = tree.read(path, 'utf8');
  if (!ranInit(tree) || before === null) return { nextSteps: [] };
  let tsconfig: Tsconfig;
  try {
    tsconfig = parseJson<Tsconfig>(before);
  } catch (error) {
    // parseJson of @nx/devkit throws a plain Error with the place of the
    // fault; a throw here would stop the pre-push bump of every repo (#7210).
    if (!Error.isError(error)) throw error;
    const wanted = options.map(
      ({ name, value }) => `"${name}": ${String(value)}`,
    );
    return {
      nextSteps: [
        `${migration}: ${path} is not JSON that Nx reads, so it is left as it is; add ${and.format(wanted)} to its compilerOptions by hand.`,
      ],
    };
  }
  const current = tsconfig.compilerOptions ?? {};
  const nextSteps = options
    .filter(({ name, value }) => current[name] === !value)
    .map(
      ({ name, value, otherwise }) =>
        `${migration}: ${path} sets "${name}": ${String(!value)}, so it stays; ${otherwise}`,
    );
  const missing = options.filter(({ name }) => current[name] === undefined);
  if (missing.length === 0) return { nextSteps };
  let after = before;
  for (const [index, { name, value }] of missing.entries()) {
    after = applyEdits(
      after,
      modify(after, ['compilerOptions', name], value, {
        // The indent of the tsconfig.base.json of init. jsonc-parser takes it
        // only for a compilerOptions it adds: a key added to an object that
        // is there takes the indent of its line.
        formattingOptions: { insertSpaces: true, tabSize: 2 },
        // Before the keys that are there: jsonc-parser puts a key it appends
        // in front of the comment that ends the last line, which then follows
        // the new key.
        getInsertionIndex: () => index,
      }),
    );
  }
  tree.write(path, after);
  return { nextSteps };
}
