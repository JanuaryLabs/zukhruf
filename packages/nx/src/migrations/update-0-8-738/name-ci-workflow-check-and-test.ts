import { realpathSync } from 'node:fs';
import { join } from 'node:path';

import { type Tree, visitNotIgnoredFiles } from '@nx/devkit';
import {
  type Document,
  type Scalar,
  type YAMLMap,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  visit,
} from 'yaml';

import {
  checkAndTestName,
  checkAndTestPath,
} from '../../generators/dokploy/files.ts';

const workflows = '.github/workflows';
const ciPath = `${workflows}/ci.yml`;
const ciName = 'CI';

/** What setup-workspace@main does itself since #9896. */
const redundantEnv = { npm_config_include: 'dev', NX_PARALLEL: '100%' };

const setupWorkspace =
  /^JanuaryLabs\/zukhruf\/\.github\/actions\/setup-workspace@(.+)$/;

/** `ci.yml` on its own or under .github/workflows, not the end of another name such as compose.ci.yml. */
const ciFileName =
  /(?<=\.github\/workflows\/|(?<![\w./-]))ci\.yml(?!\.?[\w-])/g;

/**
 * `ci.yml` as the name of a workflow anywhere, also in a link beside it
 * (`./ci.yml`) and in a URL such as that of a status badge
 * (`actions/workflows/ci.yml/badge.svg`), which can be the URL of another repo.
 */
const ciWorkflowName =
  /(?<=\bworkflows\/|(?<![\w./-])(?:\.\/)?)ci\.yml(?!\.?[\w-])/;

/**
 * Lists the lines that `ciWorkflowName` matches. `git grep -E` takes a POSIX
 * pattern, which has no lookbehind and no `\w`.
 */
const listOldNames =
  "git grep -nIE --untracked '(^|[^0-9A-Za-z_./-]|(^|[^0-9A-Za-z_./-])[.]/|(^|[^0-9A-Za-z_])workflows/)ci[.]yml($|[^0-9A-Za-z_.-]|[.]($|[^0-9A-Za-z_-]))'";

/** The files, and the lines of one file, that the next steps list, so a data file does not bury the rest. */
const shown = 20;

/**
 * #9902: the CI workflow says what it does. A ci.yml whose name is CI becomes
 * check-and-test.yml with the name Check and test, and each workflow_run
 * trigger and each `ci.yml` in the workflows and in .github/zizmor.yml
 * follows: a deploy that starts on the old name never starts again, with no
 * error. setup-workspace@main installs the devDependencies and sets
 * NX_PARALLEL itself, so the workflows that call it drop both variables. The
 * edits are on the text, so each file keeps its comments and its format.
 *
 * #10036: another file can name the ci.yml of another repo, or tell what was
 * true on a day, as an ADR does. So each line that still names ci.yml stays,
 * and a next step for its file lists it.
 *
 * #10726: a variable in an env that is in braces or an alias has no line of
 * its own to cut, so it stays, with a next step.
 *
 * #10738: a cut is written only when the rest of the workflow keeps its
 * values. An alias can read the env or the variable, and a job that reads it
 * does not have to call setup-workspace.
 */
export default function nameCiWorkflowCheckAndTest(tree: Tree): {
  nextSteps: string[];
} {
  if (tree.exists(checkAndTestPath)) {
    return {
      nextSteps: tree.exists(ciPath)
        ? [
            `name-ci-workflow-check-and-test: ${checkAndTestPath} and ${ciPath} are both there, so nothing changed. Keep one of them, and make each workflow_run trigger name it (#9902).`,
          ]
        : [],
    };
  }

  const ci = tree.read(ciPath, 'utf-8');
  const renames = ci !== null && parseDocument(ci).get('name') === ciName;
  if (renames) {
    edit(tree, ciPath, renameWorkflow);
    tree.rename(ciPath, checkAndTestPath);
    edit(tree, '.github/zizmor.yml', renameFile);
  }
  const nextSteps: string[] = [];
  for (const file of tree.children(workflows)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const path = `${workflows}/${file}`;
    if (renames) {
      edit(tree, path, (text) => renameFile(renameTrigger(text)));
    }
    edit(tree, path, dropRedundantEnv);
    nextSteps.push(...keptEnvSteps(tree, path));
  }
  edit(tree, '.gitignore', ignoreCpuReport);
  if (renames) nextSteps.push(...oldNameSteps(tree));
  return { nextSteps };
}

/** A next step for each variable that dropRedundantEnv leaves in the workflow. */
function keptEnvSteps(tree: Tree, path: string): string[] {
  const text = tree.read(path, 'utf-8') ?? '';
  return redundantEntries(text, parseDocument(text)).map(
    ({ envLine, variable, hasLines }) => {
      const place = `name-ci-workflow-check-and-test: ${path}:${envLine + 1} sets ${variable} in an env that`;
      return hasLines
        ? `${place} stays: without the line of ${variable}, the file is not valid YAML or another value in it changes, as when an alias reads it. setup-workspace@main sets it itself, so remove it by hand, after each alias that reads it has a value of its own (#10738).`
        : `${place} is in braces or an alias, so it stays; setup-workspace@main sets it itself, so remove it by hand (#10726).`;
    },
  );
}

/** A next step for each file that names ci.yml after the edits, and one that gives the command for the rest. */
function oldNameSteps(tree: Tree): string[] {
  const files: { path: string; lines: number[] }[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    const text = tree.read(path, 'utf-8');
    if (!text?.includes('ci.yml')) return;
    // Git reads a file with a NUL byte as binary, and follows no symbolic link.
    if (text.includes('\0') || isLinked(tree, path)) return;
    const lines = text
      .split('\n')
      .flatMap((line, index) => (ciWorkflowName.test(line) ? [index + 1] : []));
    if (lines.length > 0) files.push({ path, lines });
  });
  const listed = files
    .slice(0, shown)
    .map(({ path, lines }) => ({ path, lines: lines.slice(0, shown) }));
  const nextSteps = listed.map(
    ({ path, lines }) =>
      `name-ci-workflow-check-and-test: ${path} still names ci.yml, which is check-and-test.yml now, at line ${lines.join(', ')}. A line can mean the workflow of another repo, or tell what was true before, so each stays; where it means the workflow of this repo, write the new name by hand (#10036).`,
  );
  const total = lineCount(files);
  if (lineCount(listed) < total) {
    nextSteps.push(
      `name-ci-workflow-check-and-test: the steps above list ${lineCount(listed)} of the ${total} lines, and ${listed.length} of the ${files.length} files, that still name ci.yml (#10036). This command, at the root of the repo, lists them all: ${listOldNames}`,
    );
  }
  return nextSteps;
}

function lineCount(files: { lines: number[] }[]): number {
  return files.reduce((count, { lines }) => count + lines.length, 0);
}

/** Whether `path` goes through a symbolic link on disk. */
function isLinked(tree: Tree, path: string): boolean {
  try {
    return (
      realpathSync(join(tree.root, path)) !==
      join(realpathSync(tree.root), path)
    );
  } catch (error) {
    // Only the Tree holds the file: this run writes it.
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function edit(tree: Tree, path: string, change: (text: string) => string) {
  const before = tree.read(path, 'utf-8');
  if (before === null) return;
  const after = change(before);
  if (after !== before) tree.write(path, after);
}

function renameFile(text: string): string {
  return text.replaceAll(ciFileName, 'check-and-test.yml');
}

function renameWorkflow(text: string): string {
  return renameScalars(text, [parseDocument(text).get('name', true)]);
}

function renameTrigger(text: string): string {
  const named = parseDocument(text).getIn(
    ['on', 'workflow_run', 'workflows'],
    true,
  );
  return renameScalars(text, isSeq(named) ? named.items : [named]);
}

/** Gives each of `nodes` that is the name CI the new name, inside the quotes it has. */
function renameScalars(text: string, nodes: unknown[]): string {
  return nodes
    .filter((node): node is Scalar => isScalar(node) && node.value === ciName)
    .map((node) => offsetOf(node))
    .toSorted((a, b) => b - a)
    .reduce(
      (result, start) =>
        result.slice(0, start) +
        result.slice(start).replace(ciName, checkAndTestName),
      text,
    );
}

function dropRedundantEnv(text: string): string {
  const values = otherValues(text);
  if (values === undefined) return text;
  const edited = redundantEntries(text, parseDocument(text))
    .filter(({ hasLines }) => hasLines)
    .map(({ envLine, env, variable }) =>
      withoutKey(text, envLine, env, variable),
    )
    .find((without) => otherValues(without) === values);
  // One removal moves the positions of the rest, so the text is read again.
  return edited === undefined ? text : dropRedundantEnv(edited);
}

/**
 * The values of the workflow, as JSON, without each variable that
 * setup-workspace sets itself, or undefined when the text is not valid YAML.
 */
function otherValues(text: string): string | undefined {
  const read = parseDocument(text);
  if (read.errors.length > 0) return undefined;
  let json: string;
  try {
    // JSON writes each alias out, so each job that reads an env has its own.
    // The default limit of 100 guards a server against a stranger's file, and this file is the
    // repo's own. Anchors that nest double the JSON at each level, so a limit stays.
    json = JSON.stringify(read.toJS({ maxAliasCount: 10_000 }));
  } catch (error) {
    // An alias with no anchor is no parse error: yaml throws when it reads it.
    // JSON.stringify throws a TypeError for an alias inside its own anchor.
    if (error instanceof ReferenceError || error instanceof TypeError) {
      return undefined;
    }
    throw error;
  }
  const document = parseDocument(json);
  for (const { owner, env, variable } of redundantEntries(json, document)) {
    env.delete(variable);
    if (env.items.length === 0) owner.delete('env');
  }
  return JSON.stringify(document);
}

interface RedundantEntry {
  variable: string;
  envLine: number;
  /** The workflow or the job. */
  owner: YAMLMap;
  env: YAMLMap;
  /** Whether the env has a line for each key: it is not in braces or an alias. */
  hasLines: boolean;
}

/** Each variable that setup-workspace sets itself, in the env of the workflow or of a job that calls it. */
function redundantEntries(text: string, document: Document): RedundantEntry[] {
  const root = document.contents;
  if (!isMap(root)) return [];
  const jobs = root.get('jobs');
  const owners = [
    root,
    ...(isMap(jobs) ? jobs.items : []).map((job) => job.value),
  ];
  return owners.flatMap((owner) => {
    if (!isMap(owner) || !setsUpWorkspace(owner)) return [];
    const pair = owner.items.find(({ key }) => nameOf(key) === 'env');
    const given = pair?.value;
    const env = isAlias(given) ? given.resolve(document) : given;
    if (pair === undefined || !isMap(env)) return [];
    return Object.entries(redundantEnv)
      .filter(([variable, value]) => env.get(variable) === value)
      .map(([variable]) => ({
        variable,
        envLine: lineOf(text, pair.key),
        owner,
        env,
        hasLines: env === given && !env.flow,
      }));
  });
}

/** Whether `owner` calls setup-workspace, each time at main: an older ref sets neither variable. */
function setsUpWorkspace(owner: YAMLMap): boolean {
  const refs: (string | undefined)[] = [];
  visit(owner, {
    Pair(_, { key, value }) {
      if (nameOf(key) !== 'uses' || !isScalar(value)) return;
      const call = setupWorkspace.exec(String(value.value));
      if (call !== null) refs.push(call[1]);
    },
  });
  return refs.length > 0 && refs.every((ref) => ref === 'main');
}

/**
 * The text without the line of `name`, without the comment that explains only
 * it, and without `env:` when no other key is left. That comment is the
 * paragraph directly above the line, or a paragraph above `env:` that names
 * the key.
 */
function withoutKey(
  text: string,
  envLine: number,
  env: YAMLMap,
  name: string,
): string {
  const lines = text.split('\n');
  const names = env.items.map(({ key }) => nameOf(key));
  const index = names.indexOf(name);
  const keyLine = lineOf(text, env.items[index]?.key);
  const others = names.filter((other) => other !== name);

  const aboveEnv = paragraphsAbove(lines, envLine);
  const keptAboveEnv = aboveEnv.paragraphs.filter(
    (paragraph) => !mentions(paragraph, [name]) || mentions(paragraph, others),
  );
  const aboveKey = paragraphsAbove(lines, keyLine);
  const keptAboveKey = aboveKey.paragraphs.filter(
    (paragraph, position, { length }) =>
      position < length - 1 || mentions(paragraph, names.slice(index + 1)),
  );

  const before = [
    ...lines.slice(0, aboveEnv.start),
    ...joined(keptAboveEnv, lines[envLine]),
    ...(others.length > 0 ? [lines[envLine]] : []),
    ...lines.slice(envLine + 1, aboveKey.start),
    ...joined(keptAboveKey, lines[keyLine]),
  ];
  const after = lines.slice(keyLine + 1);
  if (others.length === 0 && before.at(-1) === '' && after[0] === '') {
    after.shift();
  }
  return [...before, ...after].join('\n');
}

/** The comment that ends right above `line`, split at each bare `#`. */
function paragraphsAbove(
  lines: string[],
  line: number,
): { start: number; paragraphs: string[] } {
  let start = line;
  while (/^\s*#/.test(lines[start - 1] ?? '')) start -= 1;
  const comment = lines.slice(start, line).join('\n');
  return {
    start,
    paragraphs: comment === '' ? [] : comment.split(/\n[ \t]*#[ \t]*\n/),
  };
}

/** The paragraphs with a bare `#` between them, at the indent of `line`. */
function joined(paragraphs: string[], line = ''): string[] {
  const indent = /^\s*/.exec(line)?.[0] ?? '';
  return paragraphs.length === 0 ? [] : [paragraphs.join(`\n${indent}#\n`)];
}

function mentions(paragraph: string, names: string[]): boolean {
  return names.some((name) => new RegExp(`\\b${name}\\b`).test(paragraph));
}

function nameOf(key: unknown): string {
  return String(isScalar(key) ? key.value : key);
}

function offsetOf(node: unknown): number {
  return (isScalar(node) ? node.range?.[0] : undefined) ?? 0;
}

function lineOf(text: string, node: unknown): number {
  return text.slice(0, offsetOf(node)).split('\n').length - 1;
}

function ignoreCpuReport(text: string): string {
  const lines = text.split('\n');
  const report = lines.indexOf('test-results.xml');
  if (report === -1 || lines.includes('test-cpu.jsonl')) return text;
  return lines.toSpliced(report + 1, 0, 'test-cpu.jsonl').join('\n');
}
