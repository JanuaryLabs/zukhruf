import { type Tree, formatFiles, logger, readJson } from '@nx/devkit';

import { ranInit, updateJsonIfChanged } from '../workspace.ts';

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
 * A value that is there stays, a false one is logged, and a repo with no
 * tsconfig.base.json gets none.
 */
export default async function useErasableSyntaxOnly(tree: Tree): Promise<void> {
  if (!ranInit(tree) || !tree.exists(path)) return;
  let tsconfig: Tsconfig;
  try {
    tsconfig = readJson<Tsconfig>(tree, path);
  } catch (error) {
    // parseJson of @nx/devkit throws a plain Error with the place of the
    // fault; a throw here would stop the pre-push bump of every repo (#7210).
    if (!Error.isError(error)) throw error;
    logger.warn(
      `${name}: ${path} is not JSON that Nx reads, so it is left as it is; add "erasableSyntaxOnly": true to its compilerOptions by hand.`,
    );
    return;
  }
  if (tsconfig.compilerOptions?.erasableSyntaxOnly === false) {
    logger.warn(
      `${name}: ${path} sets "erasableSyntaxOnly": false, so it stays; the compiler then lets enums, namespaces and parameter properties through, which Node's type stripping cannot erase.`,
    );
    return;
  }
  updateJsonIfChanged<Tsconfig>(tree, path, (value) => {
    value.compilerOptions ??= {};
    value.compilerOptions.erasableSyntaxOnly ??= true;
  });
  await formatFiles(tree);
}
