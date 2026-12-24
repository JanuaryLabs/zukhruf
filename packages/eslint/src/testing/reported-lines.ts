import assert from 'node:assert/strict';

import { fixtureWorkspace } from './fixture-workspace.ts';
import { fixtureConfig, lint } from './run-eslint.ts';

export interface RuleUnderTest {
  /** The rule id, such as `zukhruf/no-nock`. */
  readonly id: string;
  /** The configs of `@zukhruf/eslint` that the fixture extends, such as `zukhruf/base`. */
  readonly configs: readonly string[];
  /** The `lib` of the fixture's tsconfig, when the code under lint needs one beyond TypeScript's default. */
  readonly lib?: readonly string[];
  /** The other files of the workspace by path, such as the package.json of an app. */
  readonly workspace?: Readonly<Record<string, string>>;
  /** What each message of the rule matches. */
  readonly message: RegExp;
}

/** Lints `file`, holding `lines`, with the rule's configs, asserts each message of the rule, and returns the line of each finding of the rule. */
export async function reportedLines(
  rule: RuleUnderTest,
  file: string,
  lines: readonly string[],
): Promise<number[]> {
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    // `types: []` keeps the fixture from loading @types the temporary folder does not have.
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        types: [],
        ...(rule.lib === undefined ? {} : { lib: rule.lib }),
      },
      include: ['**/*.ts'],
    }),
    'eslint.config.mjs': fixtureConfig(
      `{ plugins: { zukhruf }, extends: [${rule.configs.map((config) => `'${config}'`).join(', ')}] }`,
    ),
    ...rule.workspace,
    [file]: `${lines.join('\n')}\n`,
  });
  const own = (await lint(workspace.root, [file])).filter(
    ({ ruleId }) => ruleId === rule.id,
  );
  for (const { message } of own) assert.match(message, rule.message);
  return own.map(({ line }) => line);
}
