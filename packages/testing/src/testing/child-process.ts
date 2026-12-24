/** The URL of this package's Docker library, as source text for a file that a test writes. */
export const library = JSON.stringify(
  new URL('../docker/index.ts', import.meta.url).href,
);

/**
 * The environment of a Node process that a test starts, such as a runner of
 * a test file: this process's, without NODE_TEST_CONTEXT, with which a runner
 * launched from a test process would skip its files.
 */
export const childEnvironment = (): Record<string, string | undefined> => ({
  ...process.env,
  // Undefined, not deleted: the object spreads process.env, and Node passes
  // no variable whose value is undefined.
  NODE_TEST_CONTEXT: undefined,
});

/** The next line that a child process writes. */
export async function nextLine(lines: AsyncIterator<string>): Promise<string> {
  const next = await lines.next();
  if (next.done === true) throw new Error('the process ended with no line');
  return next.value;
}
