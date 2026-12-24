// The `generate` target of `@zukhruf/nx/mod` runs this in the project root:
// `node generate.js <plugin>`, with the plugin root from the project root.
// Claude Code writes the types of a mod when it loads the plugin in a
// headless session where the mod is being developed
// (CLAUDE_CODE_PLUGIN_DIR_WATCH=1, changelog 2.1.295). `/reload-plugins` is a
// local command, so the session asks no model and ends by itself (ADR 0036).
import { readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { Command, ExitError, StartError } from '@zukhruf/process';

const {
  positionals: [plugin, ...rest],
} = parseArgs({ allowPositionals: true });
if (plugin === undefined || rest.length > 0) {
  throw new Error('Run `generate.js <plugin root>`.');
}
const named = resolve(plugin);

// The no-spend guard: if a later Claude Code sent the prompt to a model, the
// request would go to a port where nothing listens, with a key that cannot
// authenticate. A Bedrock, Vertex or Foundry route would pass by the base URL
// with the cloud's own credentials, so the session gets none of them.
const otherProviders = new Set([
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
]);
const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !otherProviders.has(name)),
  ),
  CLAUDE_CODE_PLUGIN_DIR_WATCH: '1',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
  ANTHROPIC_API_KEY: 'invalid',
};

async function claude(args: [string, ...string[]]) {
  const name = `claude ${args[0]}`;
  let completed;
  try {
    completed = await new Command('claude', args, {
      env: environment,
      clock: globalThis,
      name,
    }).run();
  } catch (error) {
    if (
      error instanceof StartError &&
      Error.isError(error.cause) &&
      'code' in error.cause &&
      error.cause.code === 'ENOENT'
    ) {
      throw new Error(
        `The generate target of the mod ${named} needs the claude CLI on the PATH: Claude Code writes the types of a mod.`,
        { cause: error },
      );
    }
    throw error;
  }
  if (completed.exitCode !== 0) {
    throw new ExitError(name, completed);
  }
  return completed.stdout;
}

// `claude --version` prints `2.1.351 (Claude Code)`.
const version = (await claude(['--version'])).trim().replace(/ .*$/s, '');
const types = join(plugin, '.claude-plugin', 'types');
await rm(types, { recursive: true, force: true });
await claude([
  '--plugin-dir',
  plugin,
  '-p',
  '/reload-plugins',
  '--tools',
  '',
  '--strict-mcp-config',
  '--setting-sources',
  '',
  '--no-session-persistence',
]);

// Claude Code names its version on the first line of the types it writes. A
// run that wrote nothing ends with exit code 0 too, as with no
// CLAUDE_CODE_PLUGIN_DIR_WATCH.
const index = join(types, 'claude-code', 'index.d.ts');
const expected = `// Written by Claude Code ${version}.`;
const first = await firstLine(index);
if (first !== expected) {
  throw new Error(
    first === undefined
      ? `Claude Code ${version} loaded the plugin ${named} and wrote no ${resolve(index)}. Check that it is a mod: claude plugin validate ${named}.`
      : `${resolve(index)} starts with "${first}", not "${expected}": a different Claude Code wrote it.`,
  );
}

async function firstLine(file: string) {
  try {
    const [line] = (await readFile(file, 'utf8')).split('\n', 1);
    return line;
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}
