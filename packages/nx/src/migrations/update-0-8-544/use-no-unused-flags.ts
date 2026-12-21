import { type Tree, parseJson } from '@nx/devkit';
import { applyEdits, modify } from 'jsonc-parser';

import { ranInit } from '../workspace.ts';

const name = 'use-no-unused-flags';
const path = 'tsconfig.base.json';
const flags = ['noUnusedLocals', 'noUnusedParameters'] as const;

interface Tsconfig {
  compilerOptions?: { noUnusedLocals?: boolean; noUnusedParameters?: boolean };
}

/**
 * The root tsconfig.base.json of a repo whose nx.json init wrote gets
 * `"noUnusedLocals": true` and `"noUnusedParameters": true`, as the
 * tsconfig.base.json of init does now: the compiler reports unused locals and
 * parameters, and the lint rule @typescript-eslint/no-unused-vars stays off.
 * A value that is there stays, a false one is a next step, and a repo with no
 * tsconfig.base.json gets none. The flags go into the text of the file, so
 * its comments and its formatting stay.
 */
export default function useNoUnusedFlags(tree: Tree): {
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
        `${name}: ${path} is not JSON that Nx reads, so it is left as it is; add "noUnusedLocals": true and "noUnusedParameters": true to its compilerOptions by hand.`,
      ],
    };
  }
  const nextSteps: string[] = [];
  for (const flag of flags) {
    if (tsconfig.compilerOptions?.[flag] === false) {
      nextSteps.push(
        `${name}: ${path} sets "${flag}": false, so it stays; the compiler then lets unused code through, and the lint rule @typescript-eslint/no-unused-vars is off.`,
      );
    }
  }
  const missing = flags.filter(
    (flag) => tsconfig.compilerOptions?.[flag] === undefined,
  );
  if (missing.length === 0) return { nextSteps };
  let after = before;
  for (const [index, flag] of missing.entries()) {
    after = applyEdits(
      after,
      modify(after, ['compilerOptions', flag], true, {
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
