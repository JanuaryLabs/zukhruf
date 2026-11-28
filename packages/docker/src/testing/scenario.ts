import { Command } from '@zukhruf/process';

export interface ScenarioResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** The URL of the public entry of the package, for the import of a scenario. */
export const ENTRY = new URL('../index.ts', import.meta.url).href;

/**
 * Runs `source` as an ES module in its own Node process, with `env` as its
 * whole environment: the environment of the test process never reaches it.
 * An abort of the signal, such as `t.signal`, stops the process and rejects
 * with its reason.
 */
export async function runScenario(
  source: string,
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<ScenarioResult> {
  const scenario = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', source],
    { name: 'scenario', env, clock: globalThis },
  ).run({ signal });
  return {
    exitCode: scenario.exitCode ?? null,
    stdout: scenario.stdout,
    stderr: scenario.stderr,
  };
}

/** The last line of the standard output of a scenario, as JSON. */
export function lastJson(result: ScenarioResult): unknown {
  const lines = result.stdout.trim().split('\n');
  const last = lines.at(-1);
  if (last === undefined || last === '') {
    throw new Error(`The scenario wrote no result. stderr:\n${result.stderr}`);
  }
  return JSON.parse(last);
}

/** The environment of the test process, for a scenario that runs as a user's process runs. */
export function inheritedEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]],
    ),
  );
}
