import { registerHooks } from 'node:module';

/**
 * The export conditions that this process resolves an `import` with: Node's
 * own (`node`, `import`, `module-sync`, and `node-addons` unless addons are
 * off) and each `--conditions` of its flags and of `NODE_OPTIONS`. Node gives
 * them to a resolve hook only, so the hook is registered for one resolve of a
 * builtin and removed.
 */
export function processConditions(): readonly string[] {
  let conditions: readonly string[] | undefined;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      conditions ??= context.conditions;
      return nextResolve(specifier, context);
    },
  });
  try {
    import.meta.resolve('node:path');
  } finally {
    hooks.deregister();
  }
  if (conditions === undefined)
    throw new Error('Node.js resolved node:path without its resolve hooks.');
  return conditions;
}
