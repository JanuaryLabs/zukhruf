// File globs for the package's configs. Every glob starts with a `**` segment,
// so it means the same whichever folder the config is resolved from: a
// root-relative glob such as `apps/**` matches nothing once a project's own
// config re-exports the root config under `nx lint`.
export const TYPESCRIPT = ['**/*.ts', '**/*.tsx', '**/*.cts', '**/*.mts'];
export const JAVASCRIPT = ['**/*.js', '**/*.jsx', '**/*.cjs', '**/*.mjs'];
export const SOURCE = [...TYPESCRIPT, ...JAVASCRIPT];
export const COMMONJS = ['**/*.cjs', '**/*.cts'];
export const JSX = ['**/*.tsx', '**/*.jsx'];
/** The extensions a test file can have: `x.test.<extension>` or `x.spec.<extension>`. */
export const TEST_EXTENSIONS = [
  'ts',
  'tsx',
  'cts',
  'mts',
  'js',
  'jsx',
  'cjs',
  'mjs',
];
/** Test files, and the files of a `type-tests` folder, which tsc checks as tests and the build does not ship. */
export const TESTS = [
  `**/*.{test,spec}.{${TEST_EXTENSIONS.join(',')}}`,
  `**/type-tests/**/*.{${TEST_EXTENSIONS.join(',')}}`,
];
/** Test helpers: a file in `src/testing` is a test file too, and the build does not ship it. */
export const TEST_SUPPORT = ['**/src/testing/**'];
/** Test-support scripts run top-level like tests: their state is arrange state. */
export const FIXTURES = ['**/*.fixture.ts'];
/** A script's stdout is its interface. */
export const SCRIPTS = ['**/scripts/**'];
/** An eval is not shipped: a command line program that runs the package on its sets and prints the scores. */
export const EVALS = ['**/eval/**'];
/** A benchmark is not shipped: it makes the data it times and prints its timings, as Rust's `benches/` and Vitest's `bench` do. */
export const BENCHMARKS = ['**/bench/**'];
/** An end-to-end check is not shipped: it drives a generated workspace with its tools and prints each step (Nx's `e2e` projects). */
export const E2E = ['**/e2e/**'];
/**
 * The build context of a container image, a folder `<name>.image/` that holds
 * its `Dockerfile` and what the image needs. Its code runs in the image, as a
 * program of its own, and the image installs what it imports from the
 * context's own manifest: neither is the package's code or dependency.
 */
export const IMAGES = ['**/*.image/**'];
/** Config files run at build time on the developer's environment. */
export const CONFIG_FILES = ['**/*.config.{js,cjs,mjs,ts,mts,cts}'];
export const PACKAGE_JSON = ['**/package.json'];
export const PROJECT_JSON = ['**/project.json'];
/** The workspace configuration of Nx, with the target defaults of every project. */
export const NX_JSON = ['**/nx.json'];
export const TSCONFIG = ['**/tsconfig*.json'];
/** The workflows and the actions of a repo, which GitHub reads from `.github`. */
export const GITHUB_ACTIONS = ['**/.github/**/*.{yml,yaml}'];
export const MARKDOWN = ['**/*.md'];
/**
 * Markdown whose text is not edited for a citation: an api-extractor report,
 * which the tool writes, and an ADR, a dated record kept as written.
 */
export const RECORDED_MARKDOWN = ['**/etc/*.api.md', '**/docs/adr/**'];
/**
 * Flat config never reads .gitignore, so build output is ignored by name. A
 * name that source folders have too, such as `build`, stays out: an app that
 * writes its output there ignores it in its own config.
 */
export const BUILD_OUTPUT = [
  '**/dist',
  '**/out-tsc',
  '**/.react-router',
  '**/vite.config.*.timestamp*',
  '**/vitest.config.*.timestamp*',
];
