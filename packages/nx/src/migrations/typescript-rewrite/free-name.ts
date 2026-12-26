import * as ts from 'typescript';

/**
 * The name an import of `name` takes in a file: `name` itself, else an alias
 * that starts with `prefix`, the scope of its module (ZukhrufSqliteDatabase,
 * zukhrufOpen), with 2, 3, … after it until it is not in `taken`.
 *
 * `taken` is identifierNames of the file, or a narrower set of the names that
 * clash with the import, where the code that the import replaces holds the
 * name itself (the HostConfig of EngineApi.HostConfig).
 */
export function freeName(
  name: string,
  prefix: string,
  taken: ReadonlySet<string>,
): string {
  if (!taken.has(name)) return name;
  const alias = /^[a-z]/.test(name)
    ? `${prefix.charAt(0).toLowerCase()}${prefix.slice(1)}${name.charAt(0).toUpperCase()}${name.slice(1)}`
    : `${prefix}${name}`;
  let free = alias;
  for (let suffix = 2; taken.has(free); suffix += 1) free = `${alias}${suffix}`;
  return free;
}

/**
 * The name of each identifier of a file, in any scope and also of a property,
 * so a name outside the set cannot clash. In a JavaScript file the identifiers
 * of JSDoc are in it too, since TypeScript reads its types from there.
 */
export function identifierNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const inJavaScript = (source.flags & ts.NodeFlags.JavaScriptFile) !== 0;
  const add = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    // getChildren gives the JSDoc of a node, and forEachChild leaves it out.
    if (inJavaScript) for (const child of node.getChildren(source)) add(child);
    else ts.forEachChild(node, add);
  };
  add(source);
  return names;
}
