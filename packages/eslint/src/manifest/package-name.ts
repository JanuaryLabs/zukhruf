/**
 * The npm name of a bare specifier: `@scope/name/sub` is `@scope/name`, and
 * `name/sub` is `name`. The module imports nothing, so `./modern-node`, which
 * does not load the optional peers of the manifest rules, can import it.
 */
export function packageNameOf(specifier: string): string {
  const parts = specifier.split('/');
  return (
    specifier.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1)
  ).join('/');
}
