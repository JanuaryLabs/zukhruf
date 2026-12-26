import { createRequire } from 'node:module';
import { join } from 'node:path';

/** The rules that this migration reads, each after the plugin of @zukhruf/eslint that has it. */
const ruleIds = [
  'zukhruf/no-region-comment',
  'zukhruf/no-abort-only-signal-listener',
  'zukhruf/require-http-exception-cause',
  'modern-node/top-level-await',
] as const;

export type RuleId = (typeof ruleIds)[number];

/** What ESLint gives for one report, or, with no rule, for a file that it could not read. */
interface LintMessage {
  readonly ruleId: string | null;
  readonly message: string;
  readonly line: number;
  readonly column: number;
  /** Whether the file has a syntax error, so no rule read it. */
  readonly fatal?: boolean;
}

interface Linter {
  verifyAndFix(
    code: string,
    config: readonly object[],
    options: { filename: string; fix: (message: LintMessage) => boolean },
  ): { messages: readonly LintMessage[]; output: string };
}

/** One config object of a preset: `files` and `ignores` give the scope of its rules. */
interface Block {
  readonly rules?: Readonly<Record<string, unknown>>;
}

interface Plugin {
  readonly configs?: Readonly<Record<string, Block | readonly Block[]>>;
}

/** What this reads of each package that the host has installed. */
interface HostPackages {
  eslint: { Linter: new (options: { cwd: string }) => Linter };
  'typescript-eslint': { parser: object };
  '@zukhruf/eslint': { default: Plugin };
  '@zukhruf/eslint/modern-node': { default: Plugin };
}

/** A report of one of the rules, at its place in the fixed text. Lines and columns start at 1. */
export interface Report {
  readonly rule: RuleId;
  readonly line: number;
  readonly column: number;
}

/** One file after the fixers of the rules. */
export interface Linted {
  readonly text: string;
  /** The rules whose fixers changed the file. */
  readonly fixed: ReadonlySet<RuleId>;
  /** What the rules still report in `text`. */
  readonly reports: readonly Report[];
  /** The syntax error that kept ESLint from the file. */
  readonly failures: readonly { line: number; message: string }[];
}

/**
 * The four rules and their fixers, run by the ESLint, the parser and the
 * @zukhruf/eslint that the host has installed.
 */
export class HostLinter {
  readonly #linter: Linter;
  readonly #config: readonly object[];
  readonly #root: string;

  constructor(root: string, linter: Linter, config: readonly object[]) {
    this.#root = root;
    this.#linter = linter;
    this.#config = config;
  }

  /**
   * Fixes `text` of the file at `path`. The Linter gets the real path, because
   * two of the rules read the nearest package.json from the disk. A file that
   * no preset covers gives no report and no failure.
   */
  lint(path: string, text: string): Linted {
    const fixed = new Set<RuleId>();
    const { messages, output } = this.#linter.verifyAndFix(text, this.#config, {
      filename: join(this.#root, path),
      // A comment of the file can turn on a rule of ESLint itself.
      fix: ({ ruleId }) => {
        if (!isRuleId(ruleId)) return false;
        fixed.add(ruleId);
        return true;
      },
    });
    return {
      text: output,
      fixed: output === text ? new Set() : fixed,
      reports: messages.flatMap(({ ruleId, line, column }) =>
        isRuleId(ruleId) ? [{ rule: ruleId, line, column }] : [],
      ),
      failures: messages.filter(({ fatal }) => fatal === true),
    };
  }
}

function isRuleId(rule: string | null): rule is RuleId {
  return ruleIds.some((each) => each === rule);
}

/**
 * The linter of the repo at `root`; undefined when the repo has not installed
 * ESLint, typescript-eslint or @zukhruf/eslint, or when no preset of its
 * @zukhruf/eslint turns on one of the rules. Each rule has the scope that its
 * preset gives it.
 */
export function hostLinter(root: string): HostLinter | undefined {
  // Named require, Nx would read each package as a dependency of this one.
  const installed: <Name extends keyof HostPackages>(
    name: Name,
  ) => HostPackages[Name] = createRequire(join(root, 'package.json'));
  try {
    const { Linter } = installed('eslint');
    const { parser } = installed('typescript-eslint');
    const { default: zukhruf } = installed('@zukhruf/eslint');
    const { default: modernNode } = installed('@zukhruf/eslint/modern-node');
    const blocks = [
      zukhruf.configs?.['base'],
      zukhruf.configs?.['hono'],
      modernNode.configs?.['recommended'],
    ]
      .flat()
      .flatMap((block) => {
        const rules = Object.entries(block?.rules ?? {}).filter(([rule]) =>
          isRuleId(rule),
        );
        return rules.length === 0
          ? []
          : [{ ...block, rules: Object.fromEntries(rules) }];
      });
    if (!ruleIds.every((rule) => blocks.some(({ rules }) => rule in rules)))
      return undefined;
    return new HostLinter(root, new Linter({ cwd: root }), [
      {
        languageOptions: { parser },
        plugins: { zukhruf, 'modern-node': modernNode },
      },
      ...blocks,
    ]);
  } catch (error) {
    if (isNotInstalled(error)) return undefined;
    throw error;
  }
}

/** Whether Node found no such package, or no such entry point in it. */
function isNotInstalled(error: unknown): boolean {
  return (
    Error.isError(error) &&
    'code' in error &&
    (error.code === 'MODULE_NOT_FOUND' ||
      error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
  );
}
