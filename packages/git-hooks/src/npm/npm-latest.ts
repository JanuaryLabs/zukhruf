// The command that runs the newest npm, the npm that CI installs, never the
// npm on PATH: npx with npm@latest, before npm's own arguments (ADR 0009).
// `--yes` installs it without a prompt; without it, npx asks on a terminal
// and the hook would wait. npx gets no `--prefer-offline`: it asks the
// registry for the `latest` tag on each run, a revalidation of the cached
// packument, and runs the npm of its cache while the tag still names it, so a
// stale latest cannot stay; a new latest is installed once into that cache.
// Offline, the cached packument answers.
export const npmLatest: {
  readonly command: string;
  readonly args: readonly string[];
} = {
  command: 'npx',
  args: ['--yes', 'npm@latest'],
};
