import type { Rule } from 'eslint';

/**
 * The packages that run TypeScript source in Node, with the commands each
 * installs. Node runs a `.ts` file itself by type stripping, and every
 * workspace compiles with `erasableSyntaxOnly`, so its TypeScript is the
 * syntax that Node strips. `node --watch`, `--env-file` and `--import` give
 * what the runners added around it. Nx loads a TypeScript plugin or config
 * by type stripping too, and uses `@swc-node/register` or `ts-node` only when
 * stripping fails.
 *
 * jiti and sucrase are not here: a tool loads its own config with jiti, and
 * sucrase transforms code for a bundler. Neither runs a program.
 */
export const TYPESCRIPT_RUNNERS: ReadonlyMap<string, readonly string[]> =
  new Map([
    ['tsx', ['tsx']],
    [
      'ts-node',
      [
        'ts-node',
        'ts-node-cwd',
        'ts-node-esm',
        'ts-node-script',
        'ts-node-transpile-only',
        'ts-script',
      ],
    ],
    ['ts-node-dev', ['ts-node-dev', 'tsnd']],
    ['esno', ['esno']],
    ['esbuild-register', []],
    ['@esbuild-kit/esm-loader', []],
    ['@esbuild-kit/cjs-loader', []],
    ['@swc-node/register', []],
    ['@swc/register', ['swc-node']],
  ]);

const COMMANDS = new Map(
  [...TYPESCRIPT_RUNNERS].flatMap(([runner, commands]) =>
    commands.map((command) => [command, runner] as const),
  ),
);

/** The flags of node that load a module before the entry point. */
const PRELOAD_FLAGS = new Set([
  '--import',
  '--require',
  '-r',
  '--loader',
  '--experimental-loader',
]);

/** The package of a module specifier: `@scope/name/sub` is `@scope/name`. */
function packageOf(specifier: string): string {
  const parts = specifier.split('/');
  return (
    specifier.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1)
  ).join('/');
}

/** The commands that start another command: env, and a package manager's exec. */
const LAUNCHERS = new Set([
  'env',
  'npx',
  'pnpx',
  'bunx',
  'npm',
  'pnpm',
  'yarn',
]);

/** The subcommands of a package manager that run a command it installed. */
const EXEC_SUBCOMMANDS = new Set(['exec', 'dlx', 'x']);

/** The program that a word list starts and its arguments, past each launcher. */
function programOf(words: readonly string[]): readonly string[] {
  const [first = '', ...rest] = words;
  const program = first.split('/').at(-1) ?? '';
  if (!LAUNCHERS.has(program)) return [program, ...rest];
  // A launcher's options, the variables env sets and the exec subcommand
  // come before the program.
  const at = rest.findIndex(
    (word) =>
      !word.startsWith('-') &&
      !/^\w+=/.test(word) &&
      !EXEC_SUBCOMMANDS.has(word),
  );
  return at === -1 ? [] : programOf(rest.slice(at));
}

/**
 * The runner that the interpreter line `#!…` starts, as its program
 * (`#!/usr/bin/env tsx`, `#!/usr/bin/env -S pnpm ts-node-esm`) or as a module
 * that node loads first (`#!/usr/bin/env -S node --import tsx`).
 */
function runnerOf(shebang: string): string | undefined {
  const [program = '', ...rest] = programOf(
    shebang.slice(2).trim().split(/\s+/),
  );
  const command = COMMANDS.get(program);
  if (command) return command;
  for (const [index, word] of rest.entries()) {
    const [flag = '', value = rest[index + 1]] = word.split('=', 2);
    if (!PRELOAD_FLAGS.has(flag) || value === undefined) continue;
    const runner = packageOf(value);
    if (TYPESCRIPT_RUNNERS.has(runner)) return runner;
  }
  return undefined;
}

/**
 * A file whose first line starts it with tsx or another TypeScript runner
 * runs on that runner, which Node's own type stripping replaces.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow an interpreter line that runs the file with tsx or another TypeScript runner; Node runs TypeScript by type stripping',
    },
    schema: [],
    messages: {
      runner:
        'The first line runs this file with {{runner}}. Node runs TypeScript itself by type stripping: start it with #!/usr/bin/env node, and use node --watch, --env-file or --import for what {{runner}} added.',
    },
  },
  create(context) {
    return {
      Program() {
        const [first = ''] = context.sourceCode.lines;
        if (!first.startsWith('#!')) return;
        const runner = runnerOf(first);
        if (!runner) return;
        context.report({
          loc: {
            start: { line: 1, column: 0 },
            end: { line: 1, column: first.length },
          },
          messageId: 'runner',
          data: { runner },
        });
      },
    };
  },
};

export default rule;
