/** The URL of this package's Docker library, as source text for a file that a test writes. */
export const library = JSON.stringify(
  new URL('../docker/index.ts', import.meta.url).href,
);

/** The URL of the module of the run of a process, as source text for a file that a test writes: its `runId` is the run of the process that runs the file. */
export const runModule = JSON.stringify(
  new URL('../docker/run-records.ts', import.meta.url).href,
);

/**
 * The environment of a Node process that a test starts, such as a runner of
 * a test file: this process's, without NODE_TEST_CONTEXT, with which a runner
 * launched from a test process would skip its files. Each test process is a
 * run of its own (ADR 0048), so the process gets no run of this one.
 */
export const childEnvironment = (): Record<string, string | undefined> => ({
  ...process.env,
  // Undefined, not deleted: the object spreads process.env, and Node passes
  // no variable whose value is undefined.
  NODE_TEST_CONTEXT: undefined,
});
