import { relative, sep } from 'node:path';

import type { PackagedSnapshot } from './snapshot/snapshot.ts';

// One error of the lint: a message of severity 2.
export interface LintError {
  // Relative to the top of the repo, with forward slashes.
  readonly path: string;
  readonly line: number;
  readonly message: string;
  readonly ruleId: string | null;
}

// What the lint of a commit's files gave: the errors when ESLint ran, or why
// it could not run.
export type Lint =
  | { readonly kind: 'linted'; readonly errors: readonly LintError[] }
  | { readonly kind: 'unrunnable'; readonly reason: string };

// One result of `eslint --format json`.
interface LintResult {
  readonly filePath: string;
  readonly messages: readonly {
    readonly severity: number;
    readonly line?: number;
    readonly message: string;
    readonly ruleId: string | null;
  }[];
}

function isLintResults(value: unknown): value is readonly LintResult[] {
  return (
    Array.isArray(value) &&
    value.every(
      (result: unknown) =>
        typeof result === 'object' &&
        result !== null &&
        'filePath' in result &&
        'messages' in result &&
        Array.isArray(result.messages),
    )
  );
}

// Lints `paths`, relative to the top of the repo, with the commit's own
// ESLint and config in the snapshot of the commit, and changes nothing. A
// path that the config ignores gives no warning.
export async function lint(
  snapshot: PackagedSnapshot,
  paths: readonly string[],
): Promise<Lint> {
  const sorted = paths.toSorted();
  const { status, stdout, stderr } = await snapshot.bin('eslint', [
    '--format',
    'json',
    '--no-warn-ignored',
    '--',
    ...sorted,
  ]);
  // ESLint exits with 2 when it cannot run, such as a broken config.
  if (status === 2 || status === null)
    return {
      kind: 'unrunnable',
      reason: `eslint could not lint ${sorted.join(', ')}:\n${stderr.trimEnd()}`,
    };
  const results: unknown = JSON.parse(stdout);
  if (!isLintResults(results))
    throw new TypeError(
      `eslint gave ${stdout.slice(0, 200)}, not lint results`,
    );
  const errors: LintError[] = [];
  for (const { filePath, messages } of results) {
    // ESLint gives a path of the platform: on Windows, with backslashes.
    const path = relative(snapshot.folder, filePath).split(sep).join('/');
    for (const { severity, line, message, ruleId } of messages)
      if (severity === 2)
        errors.push({ path, line: line ?? 0, message, ruleId });
  }
  return { kind: 'linted', errors };
}

// The message of a step that the lint stops: its heading, each error as
// `<path>:<line>  <message>  <rule>`, and the command that lints the failing
// files again.
export function lintFailure(
  heading: string,
  errors: readonly LintError[],
): string {
  const failing = new Set(errors.map(({ path }) => path));
  const pronoun = failing.size === 1 ? 'it' : 'them';
  return [
    heading,
    ...errors.map(
      ({ path, line, message, ruleId }) =>
        `  ${path}:${line}  ${message}${ruleId === null ? '' : `  ${ruleId}`}`,
    ),
    `Run \`npx eslint ${[...failing].join(' ')}\`, fix ${pronoun}, stage ${pronoun}, and commit again.`,
  ].join('\n');
}
