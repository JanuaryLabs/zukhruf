// Re-declaring a third-party rule replaces every option the base config gave
// it: `'functional/no-let': 'error'` drops `allowInFunctions`, and every `let`
// inside a function becomes an error. These factories return the complete
// options of the preset. They take no entries of a host: a host entry is a
// concept of the package or an exception (ADR 0021).

/** Options for `functional/no-let`: no mutable state at module scope; locals and loop counters stay legal. */
export function noLet() {
  return { allowInFunctions: true };
}

// The side effects the monorepo standard defines: a stylesheet for the
// bundler, `env.ts` that parses the environment first, and `startup.ts` that
// connects the stores before the server serves.
const STANDARD_SIDE_EFFECTS = ['**/*.css', '**/env.ts', '**/startup.ts'];

/** Options for `import-x/no-unassigned-import`: the standard's side-effect imports. */
export function noUnassignedImport() {
  return { allow: [...STANDARD_SIDE_EFFECTS] };
}

/** typescript-eslint's name for a type or value by where it is declared: the TS lib, a package, or a file. */
export interface TypeOrValueSpecifier {
  from: 'file' | 'lib' | 'package';
  name: string | string[];
  package?: string;
  path?: string;
}

// node:test's calls return a Promise the runner owns. typescript-eslint
// matches a member call such as `test.todo()` by the member's own name.
const NODE_TEST_CALLS: TypeOrValueSpecifier = {
  from: 'package',
  package: 'node:test',
  name: ['test', 'it', 'describe', 'suite', 'todo', 'skip', 'only'],
};

// `test.each()` and `suite.each()` return the Promises of the node:test calls
// they make.
const PARAMETERIZED_TEST_CALLS: TypeOrValueSpecifier = {
  from: 'package',
  package: '@zukhruf/parameterized-test',
  name: 'each',
};

/** Options for `@typescript-eslint/no-floating-promises`: the calls of node:test and `@zukhruf/parameterized-test` are safe. */
export function noFloatingPromises() {
  return {
    allowForKnownSafeCalls: [NODE_TEST_CALLS, PARAMETERIZED_TEST_CALLS],
  };
}
