// The default export is the module object itself; syncBuiltinESMExports copies
// a function replaced on it to the named exports that the code under test
// imports.
import { AsyncLocalStorage } from 'node:async_hooks';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

type FsPromises = typeof fsPromises;

/** The names of the functions of node:fs/promises. */
type FunctionName = {
  [K in keyof FsPromises]: FsPromises[K] extends (...args: never[]) => unknown
    ? K
    : never;
}[keyof FsPromises];

/** A fake of the function `name` of node:fs/promises, with the arguments of its last overload. */
export type Fake<Name extends FunctionName> = (
  ...args: Parameters<FsPromises[Name]>
) => ReturnType<FsPromises[Name]>;

/** The fakes of a scope: each answers the calls of its function; a function without one stays real. */
export type Fakes<Name extends FunctionName> = { [K in Name]?: Fake<K> };

/**
 * Interposes on the functions `names` of node:fs/promises: replaces each, once
 * for the whole process, by one that calls the fake of the `fakes` scope it
 * runs in, or the real function outside any. `fakes.run(scope, fn)` runs `fn`
 * with the fakes of `scope`, which answer the calls of `fn` and of each
 * callback and promise started in it.
 *
 * The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so a
 * fake reaches only the calls of its own test (#6308). A fake that reaches
 * the file system calls `real`, since the named exports lead back to the
 * replacement. Call it once per function and process, at the load of a test
 * file.
 */
export function interpose<const Name extends FunctionName>(
  ...names: Name[]
): { real: Pick<FsPromises, Name>; fakes: AsyncLocalStorage<Fakes<Name>> } {
  const real: Pick<FsPromises, Name> = { ...fsPromises };
  const fakes = new AsyncLocalStorage<Fakes<Name>>();
  Object.assign(
    fsPromises,
    Object.fromEntries(
      names.map((name) => [
        name,
        (...args: unknown[]): unknown =>
          Reflect.apply(
            fakes.getStore()?.[name] ?? real[name],
            undefined,
            args,
          ),
      ]),
    ),
  );
  syncBuiltinESMExports();
  return { real, fakes };
}
