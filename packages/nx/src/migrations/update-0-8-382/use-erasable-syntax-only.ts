import { type Tree, parseJson } from '@nx/devkit';
import { applyEdits, modify } from 'jsonc-parser';

import { ranInit } from '../workspace.ts';

const name = 'use-erasable-syntax-only';
const path = 'tsconfig.base.json';

interface Tsconfig {
  compilerOptions?: { erasableSyntaxOnly?: boolean };
}

/**
 * The root tsconfig.base.json of a repo whose nx.json init wrote gets
 * `"erasableSyntaxOnly": true`, as the tsconfig.base.json of init does now:
 * Node's type stripping cannot erase enums, namespaces and parameter
 * properties, and the compiler then refuses them, so zukhruf/no-enum can go.
 * A value that is there stays, a false one is a next step, and a repo with no
 * tsconfig.base.json gets none. The flag goes into the text of the file, so
 * its comments and its formatting stay.
 */
export default function useErasableSyntaxOnly(tree: Tree): {
  nextSteps: string[];
} {
  const before = tree.read(path, 'utf8');
  if (!ranInit(tree) || before === null) return { nextSteps: [] };
  let tsconfig: Tsconfig;
  try {
    tsconfig = parseJson<Tsconfig>(before);
  } catch (error) {
    // parseJson of @nx/devkit throws a plain Error with the place of the
    // fault; a throw here would stop the pre-push bump of every repo (#7210).
    if (!Error.isError(error)) throw error;
    return {
      nextSteps: [
        `${name}: ${path} is not JSON that Nx reads, so it is left as it is; add "erasableSyntaxOnly": true to its compilerOptions by hand.`,
      ],
    };
  }
  if (tsconfig.compilerOptions?.erasableSyntaxOnly === false) {
    return {
      nextSteps: [
        `${name}: ${path} sets "erasableSyntaxOnly": false, so it stays; the compiler then lets enums, namespaces and parameter properties through, which Node's type stripping cannot erase.`,
      ],
    };
  }
  if (tsconfig.compilerOptions?.erasableSyntaxOnly !== undefined)
    return { nextSteps: [] };
  const after = applyEdits(
    before,
    modify(before, ['compilerOptions', 'erasableSyntaxOnly'], true, {
      // The indent of the tsconfig.base.json of init. jsonc-parser takes it
      // only for a compilerOptions it adds: a key added to an object that
      // is there takes the indent of its line.
      formattingOptions: { insertSpaces: true, tabSize: 2 },
      // Before the keys that are there: jsonc-parser puts a key it appends
      // in front of the comment that ends the last line, which then follows
      // the new key.
      getInsertionIndex: () => 0,
    }),
  );
  tree.write(path, after);
  return { nextSteps: [] };
}
