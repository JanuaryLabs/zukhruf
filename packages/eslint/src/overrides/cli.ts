#!/usr/bin/env node
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';

import { ESLint } from 'eslint';

import { type HostConfig, loadHostConfig } from './host-config.ts';
import { takenNames } from './owner-names.ts';
import { findingText, weakenings } from './weakenings.ts';

const usage = `Usage: zukhruf-eslint-overrides [--project <name>]

Checks the files of each Nx project in the current folder, as \`eslint .\`
lints them there, or with --project only the files of that project, as the
lint:overrides target of @zukhruf/nx/lint runs it. Prints one line for each rule of @zukhruf/eslint that the
ESLint config of a file makes weaker than the preset, for each preset of every
file that the config scopes, and for each package.json that takes the name of
an owner of a rule of zukhruf. A weakening by a block named generated/… is code
that a tool writes: its line starts with "generated:" and is not a finding.

Exit codes: 0 no finding, 1 a finding, 2 the check could not run.
`;

const exitCodes = { none: 0, findings: 1, failed: 2 } as const;

type Devkit = typeof import('@nx/devkit');

function workspacePath(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

type Graph = ReturnType<Devkit['readCachedProjectGraph']>;

/** The projects at or under `folder`. */
function projectsIn(nx: Devkit, graph: Graph, folder: string): string[] {
  const here = workspacePath(nx.workspaceRoot, folder);
  const projects = Object.values(graph.nodes).filter(
    ({ data: { root } }) =>
      here === '' || root === here || root.startsWith(`${here}/`),
  );
  if (projects.length === 0)
    throw new Error(`No Nx project is at or under ${here}.`);
  return projects.map(({ name }) => name);
}

/**
 * The workspace-relative files that Nx's file map gives the project named
 * `project`, or each project at or under `folder`: the files that Nx hashes
 * for the project's lint.
 */
async function projectFiles(
  nx: Devkit,
  folder: string,
  project: string | undefined,
): Promise<string[]> {
  const graph = nx.readCachedProjectGraph();
  if (project !== undefined && graph.nodes[project] === undefined)
    throw new Error(`No Nx project is named ${project}.`);
  const names =
    project === undefined ? projectsIn(nx, graph, folder) : [project];
  const fileMap = await nx.createProjectFileMapUsingProjectGraph(graph);
  return names.flatMap((name) => (fileMap[name] ?? []).map(({ file }) => file));
}

/** The things each finding line counts, files or blocks, by the line. */
class Findings {
  readonly #unit: string;
  readonly #things = new Map<string, [string, ...string[]]>();

  constructor(unit: 'file' | 'block') {
    this.#unit = unit;
  }

  add(line: string, thing: string): void {
    const things = this.#things.get(line);
    if (things) things.push(thing);
    else this.#things.set(line, [thing]);
  }

  lines(): string[] {
    return [...this.#things]
      .map(([line, things]) => {
        const count = `${things.length} ${this.#unit}${things.length === 1 ? '' : 's'}`;
        return `${line} in ${count}, e.g. ${things[0]}`;
      })
      .toSorted();
  }
}

async function weakeningLines(
  root: string,
  folder: string,
  files: readonly string[],
): Promise<{ lines: string[]; generated: string[]; configs: HostConfig[] }> {
  const host = new ESLint({ cwd: folder });
  const configs = new Map<string, HostConfig>();
  const findings = new Findings('file');
  const generated = new Findings('file');
  for (const file of files) {
    const path = join(root, file);
    // First, because it throws for a file with no config file, where
    // findConfigFile gives undefined: the check could not run.
    const hostConfig = await host.calculateConfigForFile(path);
    const configFile = await host.findConfigFile(path);
    if (configFile === undefined) continue;
    // Loaded before a file with no config is skipped: a preset scoped to a glob
    // that matches no file gives no file a config, and its scope is a finding.
    const config =
      configs.get(configFile) ?? (await loadHostConfig(configFile));
    configs.set(configFile, config);
    if (hostConfig === undefined) continue;
    const presetConfig = await config.presetConfig(path);
    if (presetConfig === undefined) continue;
    for (const weakening of weakenings(hostConfig, presetConfig)) {
      const block = await config.blockBehind(path, weakening, hostConfig);
      const source = workspacePath(root, configFile);
      const where = block === undefined ? source : `${source}, ${block.label}`;
      (block?.generated === true ? generated : findings).add(
        `${where}: ${findingText(weakening)}`,
        file,
      );
    }
  }
  return {
    lines: findings.lines(),
    generated: generated.lines().map((line) => `generated: ${line}`),
    configs: [...configs.values()],
  };
}

function scopeLines(root: string, configs: readonly HostConfig[]): string[] {
  const findings = new Findings('block');
  for (const config of configs) {
    for (const { preset, globs, block } of config.scopes()) {
      findings.add(
        `${workspacePath(root, config.path)}: ${preset}, a preset of every file, is scoped to ${globs.join(', ')}`,
        block,
      );
    }
  }
  return findings.lines();
}

async function run(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      help: { type: 'boolean', short: 'h' },
      project: { type: 'string' },
    },
  });
  if (values.help) {
    process.stdout.write(usage);
    return exitCodes.none;
  }
  // @nx/devkit is an optional peer: a host without it fails here, with exit 2.
  const nx = await import('@nx/devkit');
  const root = nx.workspaceRoot;
  const folder = process.cwd();
  const files = await projectFiles(nx, folder, values.project);
  const { lines, generated, configs } = await weakeningLines(
    root,
    folder,
    files,
  );
  const owners = takenNames(root, files).map(
    ({ manifest, name }) =>
      `${manifest}: takes the name ${name} of an owner of a rule of zukhruf, so each rule that ${name} owns is silent in its files`,
  );
  const findings = [...lines, ...scopeLines(root, configs), ...owners];
  for (const line of [...findings, ...generated])
    process.stdout.write(`${line}\n`);
  return findings.length === 0 ? exitCodes.none : exitCodes.findings;
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  process.stderr.write(
    `${Error.isError(error) ? error.message : String(error)}\n${usage}`,
  );
  process.exitCode = exitCodes.failed;
}
